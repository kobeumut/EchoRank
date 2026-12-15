import pkg from "../../package.json";

/** The EchoRank version this server runs (package.json); the `echorank` CLI it ships carries the same one. */
export const APP_VERSION: string = pkg.version;
