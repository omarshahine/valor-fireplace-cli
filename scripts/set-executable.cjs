if (process.platform !== "win32") {
  require("node:fs").chmodSync("dist/cli.js", 0o755);
}
