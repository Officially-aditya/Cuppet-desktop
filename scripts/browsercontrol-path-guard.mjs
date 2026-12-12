// BrowserControl screenshots stay in the RPC result. Staging rejects a runtime
// that reintroduces filesystem writes to a fixed device path.
const FILE_WRITE_CALL = /\b(?:[\w$]*fs(?:\.promises)?\.(?:writeFile|appendFile|createWriteStream|mkdir|copyFile|rename|rm|unlink)(?:Sync)?|(?<![\w$.])(?:writeFile|appendFile|createWriteStream|mkdir|copyFile|rename|rm|unlink)(?:Sync)?)\s*\(/g;
const FIXED_LOCAL_PATH = /^(?:[a-z]:(?:[\\/]|$)|\\\\|\/(?:Users|home|root|private|Volumes)(?:\/|$))/i;

/** True if code writes to an absolute drive, network-share, or user-volume path. */
export function hasHardcodedLocalWrite(source) {
  const code = String(source);
  const writeCall = new RegExp(FILE_WRITE_CALL.source, FILE_WRITE_CALL.flags);
  let match;
  while ((match = writeCall.exec(code))) {
    const openParen = match.index + match[0].lastIndexOf('(');
    const firstArgument = readFirstArgument(code, openParen);
    if (containsFixedLocalPath(firstArgument)) return true;
  }
  return false;
}

function readFirstArgument(source, openParen) {
  let round = 0;
  let square = 0;
  let curly = 0;
  let quote = '';
  let escaped = false;

  for (let index = openParen + 1; index < source.length; index += 1) {
    const character = source[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      continue;
    }
    if (character === '(') round += 1;
    else if (character === ')') {
      if (round === 0 && square === 0 && curly === 0) return source.slice(openParen + 1, index);
      round -= 1;
    } else if (character === '[') square += 1;
    else if (character === ']') square -= 1;
    else if (character === '{') curly += 1;
    else if (character === '}') curly -= 1;
    else if (character === ',' && round === 0 && square === 0 && curly === 0) return source.slice(openParen + 1, index);
  }
  return source.slice(openParen + 1);
}

function containsFixedLocalPath(expression) {
  for (const literal of stringLiterals(expression)) {
    const normalized = literal.replace(/\\\\/g, '\\').replace(/\\\//g, '/');
    if (FIXED_LOCAL_PATH.test(normalized)) return true;
  }
  return false;
}

function* stringLiterals(source) {
  for (let index = 0; index < source.length; index += 1) {
    const quote = source[index];
    if (quote !== '"' && quote !== "'" && quote !== '`') continue;
    let value = '';
    let escaped = false;
    for (index += 1; index < source.length; index += 1) {
      const character = source[index];
      if (escaped) {
        value += `\\${character}`;
        escaped = false;
      } else if (character === '\\') escaped = true;
      else if (character === quote) break;
      else value += character;
    }
    yield value;
  }
}
