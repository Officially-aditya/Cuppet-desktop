#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { formatMoney } from './money.js';
import { buildReport } from './report.js';

const USAGE = 'usage: cli.js report <orders.json> [--tax <rate>] [--json]';

export function main(argv, { out = (text) => process.stdout.write(`${text}\n`), read = (path) => readFileSync(path, 'utf8') } = {}) {
  const [command, file, ...rest] = argv;
  if (command !== 'report' || !file) {
    out(USAGE);
    return 2;
  }
  let taxRate = 0;
  let json = false;
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (flag === '--tax') {
      taxRate = Number(rest[index + 1]);
      index += 1;
      if (!Number.isFinite(taxRate)) {
        out('--tax needs a number');
        return 2;
      }
    } else if (flag === '--json') {
      json = true;
    } else {
      out(`unknown option ${flag}`);
      return 2;
    }
  }
  const orders = JSON.parse(read(file));
  const report = buildReport(orders, { taxRate });
  if (json) out(JSON.stringify({ orderCount: report.orderCount, totalCents: report.totalCents, total: formatMoney(report.totalCents) }));
  else out(report.text);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
