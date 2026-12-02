const { Duplex } = require('node:stream');
const tar = require('node-tar');

function extract(options, files) {
  if (options.file || options.input) return tar.extract(options, files);

  // node-gyp pipes downloaded headers into a Node stream.
  // tar 8 reads that stream as an input iterable.
  return Duplex.from(async input => {
    await tar.extract({ ...options, input }, files);
  });
}

module.exports = { ...tar, extract, x: extract };
