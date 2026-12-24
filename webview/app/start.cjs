const major = Number(process.versions.node.split(".")[0]);
if (major < 24) {
  console.error("koapp: node 24 or later is required on this host; found " + process.version);
  process.exit(127);
}
require("node:module").enableCompileCache();
