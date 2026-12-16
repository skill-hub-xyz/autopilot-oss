{{/* The chart's name. */}}
{{- define "autopilot.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 50 | trimSuffix "-" -}}
{{- end -}}

{{/*
The release's objects' name: the release's name, with the chart's after it unless it holds it
already. Cut to 50 characters, so that "-api", "-data" and the like still fit Kubernetes' 63.
It also tells this install's worker Jobs from another's (AUTOPILOT_INSTALL).
*/}}
{{- define "autopilot.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "autopilot.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "autopilot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* Selects one part's pods: call with (dict "root" $ "component" "api"). */}}
{{- define "autopilot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "autopilot.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* One part's image: call with (dict "root" $ "image" .Values.api.image). */}}
{{- define "autopilot.image" -}}
{{- printf "%s:%s" .image.repository (.image.tag | default .root.Values.image.tag | default .root.Chart.AppVersion) -}}
{{- end -}}

{{/* The address people open Autopilot at (values.yaml, url). */}}
{{- define "autopilot.url" -}}
{{- if .Values.url -}}
{{- .Values.url | trimSuffix "/" -}}
{{- else if .Values.ingress.enabled -}}
{{- printf "%s://%s" (ternary "https" "http" .Values.ingress.tls.enabled) .Values.ingress.host -}}
{{- else -}}
http://localhost:8080
{{- end -}}
{{- end -}}

{{/* The API's address inside the cluster: the web app hands it the API's paths, and workers call it. */}}
{{- define "autopilot.apiAddress" -}}
{{- printf "http://%s-api:%v" (include "autopilot.fullname" .) .Values.api.service.port -}}
{{- end -}}

{{- define "autopilot.dataClaim" -}}
{{- .Values.persistence.existingClaim | default (printf "%s-data" (include "autopilot.fullname" .)) -}}
{{- end -}}

{{- define "autopilot.savesClaim" -}}
{{- .Values.saves.existingClaim | default (printf "%s-saves" (include "autopilot.fullname" .)) -}}
{{- end -}}

{{- define "autopilot.keySecret" -}}
{{- .Values.secretKey.existingSecret | default (printf "%s-key" (include "autopilot.fullname" .)) -}}
{{- end -}}
