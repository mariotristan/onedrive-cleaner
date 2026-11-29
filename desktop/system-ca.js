const tls = require("node:tls");

function enableSystemCertificates() {
  tls.setDefaultCACertificates([
    ...tls.getCACertificates("default"),
    ...tls.getCACertificates("system"),
  ]);
}

module.exports = { enableSystemCertificates };
