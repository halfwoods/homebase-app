declare const __HOMEBASE_VERSION__: string | undefined;

// Set by the build. Tests and `pnpm dev` run from source, where there's no release to name.
export const VERSION: string = typeof __HOMEBASE_VERSION__ === "string" ? __HOMEBASE_VERSION__ : "0.0.0-dev";
