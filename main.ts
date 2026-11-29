// Token launch radar: the entry program (Node 22, standard library only).
//
// Reads the sealed snapshot, scores every launch candidate with the model in lib/model.ts,
// writes the ranked board and the dashboard's dataset, copies the dashboard and its
// screenshots, and writes the dossier last, so the scorer can rebuild it byte for byte.
//
// The grader mounts the snapshot at /input and collects /output. Outside the grader's
// container, pass --input and --output (or MAKEFUN_OUTPUT_DIR) instead:
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The scorer's caps: the text cap shapes the dossier's bytes, the rest only refuse. */
const TEXT_MAX_BYTES = 65_536;
const SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };
const PLAIN_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** The value of `--name <value>` or `--name=<value>`, else the fallback. */
function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(`--${name}`);
  if (at >= 0 && at + 1 < process.argv.length) return process.argv[at + 1]!;
  const joined = process.argv.find((a) => a.startsWith(`--${name}=`));
  return joined === undefined ? fallback : joined.slice(name.length + 3);
}

function fail(message: string, code: number): never {
  process.stderr.write(`token-launch-radar: ${message}\n`);
  process.exit(code);
}

const inputArg = arg('input', '/input');
const inputFile = inputArg.endsWith('.json') ? inputArg : join(inputArg, 'snapshot.json');
if (!existsSync(inputFile)) fail(`no snapshot at ${inputFile}: pass --input <snapshot.json|directory>`, 2);
const outDir = arg('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

const snapshot = parseSnapshot(readFileSync(inputFile, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const issue = boardIssue(board, snapshot);
if (issue !== null) fail(`the model wrote a board the gate refuses: ${issue}`, 1);
const bt = radar.blind_test;
const fm = radar.fitted_model;
const fitLine =
  fm === null
    ? 'token-launch-radar: fitted model: too few live protocols to fit\n'
    : `token-launch-radar: fitted model power-law exponent=${fm.exponent} terms kept: ${(['growth', 'maturity', 'breadth'] as const).filter((t) => fm.terms[t]).join('+') || 'none'} dropped: ${(['growth', 'maturity', 'breadth'] as const).filter((t) => !fm.terms[t]).join(', ') || 'none'} launch odds global ${(fm.launch_global * 100).toFixed(0)}%\n`;
const btLine =
  bt === null
    ? 'token-launch-radar: blind test: too few live protocols to test\n'
    : `token-launch-radar: blind test LOO median error fitted ${(bt.fitted.median_ape * 100).toFixed(1)}% vs global ${(bt.baseline.median_ape * 100).toFixed(1)}% (n=${bt.fitted.n}, within 2x ${(bt.fitted.within_2x * 100).toFixed(0)}%)` +
      (bt.walk_forward === null || bt.walk_forward_baseline === null
        ? ', walk-forward: too few dated protocols\n'
        : `, walk-forward median error fitted ${(bt.walk_forward.median_ape * 100).toFixed(1)}% vs global ${(bt.walk_forward_baseline.median_ape * 100).toFixed(1)}% (train ${bt.walk_forward.n_train}, test ${bt.walk_forward.n})\n`);
const farmLine = `token-launch-radar: farm verdicts (best tier): ${board.filter((r) => r.farm.verdict === 'FARM').length} FARM / ${board.filter((r) => r.farm.verdict === 'TIPIS').length} TIPIS / ${board.filter((r) => r.farm.verdict === 'SKIP').length} SKIP\n`;
const snapLine = `token-launch-radar: snapshot accounted for: ${radar.snapshot_total} = ${radar.board_size} candidates + ${radar.set_aside_size} set aside + ${radar.live_total} live token (${radar.calibration.protocols} calibrate, ${radar.live_size} shown)\n`;

/** Copy one directory's top-level regular files into `to`, skipping dot-names. */
function copyTopLevel(from: string, to: string): string[] {
  if (!existsSync(from)) return [];
  mkdirSync(to, { recursive: true });
  const copied: string[] = [];
  for (const name of readdirSync(from)) {
    if (name.startsWith('.')) continue;
    const path = join(from, name);
    if (!statSync(path).isFile()) continue;
    copyFileSync(path, join(to, name));
    copied.push(name);
  }
  return copied;
}

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);
writeFileSync(join(outDir, 'data.js'), dataScript(radar));

const dashboardFiles = copyTopLevel(join(here, 'dashboard'), join(outDir, 'dashboard'));
const shots = copyTopLevel(join(here, 'screenshots'), join(outDir, 'screenshots'));
if (shots.length < 3) fail(`screenshots/ holds ${shots.length} image${shots.length === 1 ? '' : 's'}: hand in 3, the board, a detail view and a filtered view`, 1);
for (const name of shots) {
  if (!PLAIN_NAME.test(name)) fail(`screenshots/${name}: a name is letters, digits and . _ -, 1 to 128 characters`, 1);
}

// The dossier goes last: the scorer rebuilds it from this output and compares the bytes.
writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: TEXT_MAX_BYTES, screenshots: SCREENSHOT_CAPS, dashboard: DASHBOARD_CAPS }));

process.stdout.write(
  `token-launch-radar: ${snapshot.protocols.length} protocols, ${snapshot.watchlist.length} on the watchlist, ${board.length} candidates ranked, ${radar.live_total} live token (${radar.live_size} shown) and ${radar.set_aside_size} set aside\n` +
    `token-launch-radar: calibrated multiple ${radar.calibration.multiple} from ${radar.calibration.protocols} live protocols (p25 ${radar.calibration.p25}, p75 ${radar.calibration.p75})\n` +
    snapLine +
    fitLine +
    btLine +
    farmLine +
    `token-launch-radar: wrote ${join(outDir, 'board.json')}, ${join(outDir, 'data.js')}, ${join(outDir, 'dashboard')} (${dashboardFiles.length} files), ${join(outDir, 'screenshots')} (${shots.length} images) and ${join(outDir, 'dossier.json')}\n`,
);
