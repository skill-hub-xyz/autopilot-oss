// The two settings the app reads at build time. Both are optional.
interface ImportMetaEnv {
  /** The API's address: scheme and host, no path. Unset means the app's own host. */
  readonly VITE_API_BASE?: string;
  /** "1" answers every call from src/sample instead of the API. */
  readonly VITE_SAMPLE_DATA?: string;
}
