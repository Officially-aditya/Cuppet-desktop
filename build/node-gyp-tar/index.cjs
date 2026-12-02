const { Duplex } = require('node:stream');
const { buffer } = require('node:stream/consumers');
const tar = require('node-tar');

function extract(options, files) {
  if (options.file || options.input) return tar.extract(options, files);

  // Read the entire download so node-gyp can finish hashing it even when tar
  // stops at the end-of-archive marker.
  return Duplex.from(async source => {
    const input = await buffer(source);
    await tar.extract({ ...options, input }, files);
  });
}

module.exports = { ...tar, extract, x: extract };
