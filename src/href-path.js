// Resolving a link's href to a file on disk, shared by the VS Code extension
// and tools/build-doc.js so the Problems panel and `build-doc --check` agree on
// which links are broken. The paths an href may name are src/sdoc.js's to say
// (hrefCandidates); looking for them on disk is done here, since src/sdoc.js also
// runs in the document browser's page, so it cannot use fs.

const fs = require("fs");
const path = require("path");
const { hrefCandidates } = require("./sdoc");

function hrefPathExists(filePath, docDir) {
  return hrefCandidates(filePath).some((candidate) => {
    const absPath = path.isAbsolute(candidate) ? candidate : path.join(docDir, candidate);
    return fs.existsSync(absPath);
  });
}

module.exports = { hrefCandidates, hrefPathExists };
