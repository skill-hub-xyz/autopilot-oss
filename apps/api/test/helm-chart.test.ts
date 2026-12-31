import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAllDocuments } from "yaml";

/**
 * The Helm chart (deploy/helm/autopilot), as `helm template` renders it: with its defaults, and
 * with the ingress, saves and the other choices values.yaml offers. Needs helm on the PATH (GitHub's
 * runners have it); without it these are skipped, and say so.
 */

const CHART = path.resolve(__dirname, "../../../deploy/helm/autopilot");
const HAS_HELM = spawnSync("helm", ["version", "--short"], { stdio: "ignore" }).status === 0;

interface K8sObject {
  apiVersion: string;
  kind: string;
  metadata: { name: string; annotations?: Record<string, string>; labels?: Record<string, string> };
  spec?: Record<string, any>;
  data?: Record<string, string>;
  rules?: { apiGroups: string[]; resources: string[]; verbs: string[] }[];
}

function render(...sets: string[]): K8sObject[] {
  const args = ["template", "ap", CHART, "--namespace", "tools", ...sets.flatMap((set) => ["--set", set])];
  const text = execFileSync("helm", args, { encoding: "utf8" });
  return parseAllDocuments(text)
    .map((doc) => doc.toJSON() as K8sObject | null)
    .filter((one): one is K8sObject => one !== null);
}

const one = (objects: K8sObject[], kind: string, name: string): K8sObject => {
  const found = objects.find((object) => object.kind === kind && object.metadata.name === name);
  if (!found) throw new Error(`no ${kind} ${name} in: ${objects.map((object) => `${object.kind}/${object.metadata.name}`).join(", ")}`);
  return found;
};

type EnvVar = { name: string; value?: string; valueFrom?: Record<string, any> };
const envOf = (deployment: K8sObject): EnvVar[] => deployment.spec!.template.spec.containers[0].env as EnvVar[];
const valueOf = (deployment: K8sObject, name: string) => envOf(deployment).find((env) => env.name === name)?.value;

const APP_VERSION = /appVersion:\s*"([^"]+)"/.exec(readFileSync(path.join(CHART, "Chart.yaml"), "utf8"))![1]!;

describe.skipIf(!HAS_HELM)("the Helm chart", () => {
  it("passes helm lint, at version 0.2.0", () => {
    expect(() => execFileSync("helm", ["lint", CHART], { encoding: "utf8" })).not.toThrow();
    expect(readFileSync(path.join(CHART, "Chart.yaml"), "utf8")).toMatch(/^version: 0\.2\.0$/m);
  });

  it("with its defaults: the API, the web app, their services, the data claim, the key, and the runner's account", () => {
    const objects = render();
    expect(objects.map((object) => `${object.kind}/${object.metadata.name}`).sort()).toEqual(
      [
        "Deployment/ap-autopilot-api",
        "Deployment/ap-autopilot-web",
        "PersistentVolumeClaim/ap-autopilot-data",
        "Role/ap-autopilot-runner",
        "RoleBinding/ap-autopilot-runner",
        "Secret/ap-autopilot-key",
        "Service/ap-autopilot-api",
        "Service/ap-autopilot-web",
        "ServiceAccount/ap-autopilot",
      ].sort(),
    );

    const api = one(objects, "Deployment", "ap-autopilot-api");
    // One writer of its volume: one copy, the old stopped before the new starts.
    expect(api.spec!.replicas).toBe(1);
    expect(api.spec!.strategy).toEqual({ type: "Recreate" });
    const pod = api.spec!.template.spec;
    expect(pod.serviceAccountName).toBe("ap-autopilot");
    expect(pod.volumes).toEqual([{ name: "data", persistentVolumeClaim: { claimName: "ap-autopilot-data" } }]);
    const container = pod.containers[0];
    expect(container.image).toBe(`ghcr.io/skill-hub-xyz/autopilot-api:${APP_VERSION}`);
    expect(container.imagePullPolicy).toBe("IfNotPresent");
    expect(container.readinessProbe.httpGet).toEqual({ path: "/health", port: "http" });
    expect(container.livenessProbe.httpGet).toEqual({ path: "/health", port: "http" });
    expect(container.volumeMounts).toEqual([{ name: "data", mountPath: "/data" }]);
    expect(valueOf(api, "AUTOPILOT_RUNTIME")).toBe("kubernetes");
    // A port-forward's address when there is no ingress.
    expect(valueOf(api, "AUTOPILOT_URL")).toBe("http://localhost:8080");
    expect(valueOf(api, "AUTOPILOT_CONTROL_URL")).toBe("http://ap-autopilot-api:8080");
    expect(valueOf(api, "AUTOPILOT_INSTALL")).toBe("ap-autopilot");
    expect(valueOf(api, "AUTOPILOT_WORKER_IMAGE")).toBe(`ghcr.io/skill-hub-xyz/autopilot-worker:${APP_VERSION}`);
    expect(JSON.parse(valueOf(api, "AUTOPILOT_WORKER_RESOURCES")!)).toEqual({ requests: { cpu: "1", memory: "4Gi" }, limits: { memory: "8Gi" } });
    expect(JSON.parse(valueOf(api, "AUTOPILOT_WORKER_POD")!)).toEqual({});
    expect(valueOf(api, "AUTOPILOT_JOB_TTL_SECONDS")).toBe("3600");
    expect(envOf(api).find((env) => env.name === "AUTOPILOT_NAMESPACE")?.valueFrom).toEqual({ fieldRef: { fieldPath: "metadata.namespace" } });
    expect(envOf(api).find((env) => env.name === "AUTOPILOT_SECRET_KEY")?.valueFrom).toEqual({ secretKeyRef: { name: "ap-autopilot-key", key: "AUTOPILOT_SECRET_KEY" } });
    // Saves are off by default: no claim is named.
    expect(valueOf(api, "AUTOPILOT_SAVES_CLAIM")).toBeUndefined();
    // No secret value is ever written into an environment variable.
    for (const env of [...envOf(api), ...envOf(one(objects, "Deployment", "ap-autopilot-web"))]) {
      if (/KEY|TOKEN|SECRET|PASSWORD/.test(env.name)) expect(env.value, env.name).toBeUndefined();
    }

    const web = one(objects, "Deployment", "ap-autopilot-web");
    expect(web.spec!.template.spec.containers[0].image).toBe(`ghcr.io/skill-hub-xyz/autopilot-web:${APP_VERSION}`);
    expect(valueOf(web, "AUTOPILOT_API")).toBe("http://ap-autopilot-api:8080");
    expect(web.spec!.template.spec.automountServiceAccountToken).toBe(false);
    expect(one(objects, "Service", "ap-autopilot-web").spec).toMatchObject({ type: "ClusterIP", ports: [{ port: 8080, targetPort: "http" }] });
    expect(one(objects, "Service", "ap-autopilot-api").spec!.selector).toEqual(api.spec!.selector.matchLabels);

    // The key: 32 random bytes, kept with the data on uninstall.
    const key = one(objects, "Secret", "ap-autopilot-key");
    expect(Buffer.from(Buffer.from(key.data!.AUTOPILOT_SECRET_KEY!, "base64").toString("utf8"), "base64")).toHaveLength(32);
    expect(key.metadata.annotations).toEqual({ "helm.sh/resource-policy": "keep" });
    const data = one(objects, "PersistentVolumeClaim", "ap-autopilot-data");
    expect(data.metadata.annotations).toEqual({ "helm.sh/resource-policy": "keep" });
    expect(data.spec).toEqual({ accessModes: ["ReadWriteOnce"], resources: { requests: { storage: "10Gi" } } });

    // Only what the runner needs, in this namespace only: a Job is let go once its keys are handed
    // over (patch), and each worker's keys are a Secret it makes and never reads back.
    expect(one(objects, "Role", "ap-autopilot-runner").rules).toEqual([
      { apiGroups: ["batch"], resources: ["jobs"], verbs: ["create", "get", "list", "watch", "patch", "delete"] },
      { apiGroups: [""], resources: ["pods"], verbs: ["get", "list"] },
      { apiGroups: [""], resources: ["pods/log"], verbs: ["get"] },
      { apiGroups: [""], resources: ["secrets"], verbs: ["create"] },
    ]);
    expect(one(objects, "RoleBinding", "ap-autopilot-runner")).toMatchObject({
      roleRef: { kind: "Role", name: "ap-autopilot-runner" },
      subjects: [{ kind: "ServiceAccount", name: "ap-autopilot", namespace: "tools" }],
    });
  });

  it("with an ingress, saves, local images and workers placed: each in the objects", () => {
    const objects = render(
      "ingress.enabled=true",
      "ingress.host=autopilot.example.com",
      "ingress.className=nginx",
      "ingress.tls.enabled=true",
      "saves.enabled=true",
      "saves.storageClass=shared-files",
      "image.tag=dev",
      "image.pullPolicy=Never",
      "image.pullSecrets[0].name=registry",
      "worker.nodeSelector.kubernetes\\.io/arch=amd64",
      "persistence.keep=false",
    );
    const ingress = one(objects, "Ingress", "ap-autopilot");
    expect(ingress.spec).toEqual({
      ingressClassName: "nginx",
      tls: [{ hosts: ["autopilot.example.com"], secretName: "ap-autopilot-tls" }],
      rules: [
        {
          host: "autopilot.example.com",
          http: { paths: [{ path: "/", pathType: "Prefix", backend: { service: { name: "ap-autopilot-web", port: { name: "http" } } } }] },
        },
      ],
    });
    const api = one(objects, "Deployment", "ap-autopilot-api");
    expect(valueOf(api, "AUTOPILOT_URL")).toBe("https://autopilot.example.com");
    expect(valueOf(api, "AUTOPILOT_SAVES_CLAIM")).toBe("ap-autopilot-saves");
    expect(valueOf(api, "AUTOPILOT_WORKER_IMAGE")).toBe("ghcr.io/skill-hub-xyz/autopilot-worker:dev");
    expect(valueOf(api, "AUTOPILOT_WORKER_PULL_POLICY")).toBe("Never");
    expect(JSON.parse(valueOf(api, "AUTOPILOT_WORKER_POD")!)).toEqual({ nodeSelector: { "kubernetes.io/arch": "amd64" }, imagePullSecrets: [{ name: "registry" }] });
    expect(api.spec!.template.spec.containers[0]).toMatchObject({ image: "ghcr.io/skill-hub-xyz/autopilot-api:dev", imagePullPolicy: "Never" });
    expect(api.spec!.template.spec.imagePullSecrets).toEqual([{ name: "registry" }]);
    expect(one(objects, "Deployment", "ap-autopilot-web").spec!.template.spec.containers[0].image).toBe("ghcr.io/skill-hub-xyz/autopilot-web:dev");
    expect(one(objects, "PersistentVolumeClaim", "ap-autopilot-saves").spec).toEqual({
      accessModes: ["ReadWriteMany"],
      storageClassName: "shared-files",
      resources: { requests: { storage: "20Gi" } },
    });
    // Not kept: removed with the release.
    expect(one(objects, "PersistentVolumeClaim", "ap-autopilot-data").metadata.annotations).toBeUndefined();
    expect(one(objects, "Secret", "ap-autopilot-key").metadata.annotations).toBeUndefined();
  });

  it("uses a key, a claim and an address of your own when named, and makes none", () => {
    const objects = render("secretKey.existingSecret=my-key", "persistence.existingClaim=my-data", "url=https://ap.example.com/");
    expect(objects.some((object) => object.kind === "Secret")).toBe(false);
    expect(objects.some((object) => object.kind === "PersistentVolumeClaim")).toBe(false);
    const api = one(objects, "Deployment", "ap-autopilot-api");
    expect(envOf(api).find((env) => env.name === "AUTOPILOT_SECRET_KEY")?.valueFrom).toEqual({ secretKeyRef: { name: "my-key", key: "AUTOPILOT_SECRET_KEY" } });
    expect(api.spec!.template.spec.volumes).toEqual([{ name: "data", persistentVolumeClaim: { claimName: "my-data" } }]);
    expect(valueOf(api, "AUTOPILOT_URL")).toBe("https://ap.example.com");
  });

  it("documents every default, and holds no secret value", () => {
    const values = readFileSync(path.join(CHART, "values.yaml"), "utf8");
    for (const setting of ["url:", "tag:", "pullPolicy:", "resources:", "size:", "storageClass:", "host:", "tls:", "extraEnv:"]) expect(values).toContain(setting);
    expect(values).not.toMatch(/(token|password|apiKey|privateKey)\s*:/i);
  });
});
