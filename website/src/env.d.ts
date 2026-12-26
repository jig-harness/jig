interface ImportMetaEnv {
  readonly JIG_REPO_ROOT: string;
  readonly JIG_INSTALLABLE: import("./lib/repository.ts").Installable | null;
}
