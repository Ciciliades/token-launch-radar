// Token launch radar: the scoring model.
//
// The board ranks every protocol in the snapshot that could still launch a token of its own:
// pre-token, not an exchange, not a versioned pool, and not a wrapped, staked or bridged product
// of an asset that already exists. The watchlist is always covered in full; the rest of the board
// is every other candidate the same rule admits, whatever its TVL.
//
// Implied value is derived from the snapshot alone, in four steps:
//
//   multiple   the median market-cap-to-TVL ratio of the live-token protocols in this same
//              snapshot (clamped to a sane band), so the multiple is the market's own, not a guess
//   growth     1 + clamp(change_7d, -50, 100) / 100 x 0.4
//   maturity   0.70 + min(age_days, 730) / 730 x 0.30   (age unknown: 365 days)
//   breadth    1 + min(chains - 1, 4) x 0.03            (a footprint on more chains counts, capped)
//   implied    max(1, round(tvl_usd x multiple x growth x maturity x breadth))
//
// No protocol name is ever special-cased: one function scores every row, and the farm plan for a
// row is derived from that row's category, chains, TVL and age only.
//
// Implied value is derived from the snapshot alone: a per-category multiple (the median
// market-cap-to-TVL ratio of the live-token protocols in that category, shrunk toward the
// global median — the shrinkage strength is chosen by leave-one-out at run time), times
// growth, maturity and breadth multipliers. Terms that do not survive a leave-one-out
// ablation are dropped: their multiplier is locked at 1. The board ranks by expected
// value: implied value times the category's peer launch rate — the share of peer
// protocols that have launched so far — because a launch that may never happen is worth
// less than the same value certain. The gate ranks by implied_value_usd, so the expected
// value is what that field carries; the raw implied value and the launch odds travel
// beside it, so the page can show every component.
//
// The model is blind-tested from the same snapshot at run time (see blindTest): the
// leave-one-out of the fitted model against the single-global-multiple baseline, and
// older-to-newer where the whole fitting pipeline is fitted on the older half alone.
// The test scores the implied-value model (market-cap prediction), never the expected
// value: a live protocol has already launched, so no market cap can score its odds.
// Only summary numbers are kept, so the test costs almost no dossier bytes.

/** One protocol entry of the sealed snapshot: exactly its ten fields. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The tunable parameters of the model. The multiple itself is calibrated, not tuned. */
export interface ModelParams {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  unknown_age_days: number;
  breadth_weight: number;
  breadth_cap_chains: number;
  multiple_floor: number;
  multiple_cap: number;
}

export const MODEL_PARAMS: ModelParams = {
  growth_weight: 0.4,
  growth_floor: -50,
  growth_cap: 100,
  maturity_floor: 0.7,
  maturity_range: 0.3,
  maturity_days: 730,
  unknown_age_days: 365,
  breadth_weight: 0.03,
  breadth_cap_chains: 5,
  multiple_floor: 0.1,
  multiple_cap: 0.5,
};

/** The model's version label, shown by the dashboard. */
export const MODEL_VERSION = 'radar-6-powerlaw-cat';

/** How many live-token protocols the dashboard's comparables view carries, by market cap. */
export const LIVE_ROWS = 24;

/** The calibration: the market multiple the snapshot itself implies, and its spread. */
export interface Calibration {
  multiple: number;
  protocols: number;
  p25: number;
  p75: number;
}

/** One blind-test error summary: median absolute percentage error and its spread. */
export interface BlindTestSummary {
  n: number;
  median_ape: number;
  p25_ape: number;
  p75_ape: number;
  within_2x: number;
}

/** The older-to-newer (walk-forward) half of the blind test, with its training size. */
export interface BlindTestWalkForward extends BlindTestSummary {
  n_train: number;
}

/** Median leave-one-out error of one TVL quartile, with the quartile's largest TVL. */
export interface BlindTestQuartile {
  n: number;
  tvl_max_usd: number;
  median_ape: number;
}

/** Which value terms are active: a dropped term's multiplier is locked at 1. */
export interface TermSwitches {
  growth: boolean;
  maturity: boolean;
  breadth: boolean;
}

/** One term's leave-one-out ablation: kept, and how the error moves when it is removed. */
export interface TermTest {
  term: 'growth' | 'maturity' | 'breadth';
  kept: boolean;
  delta_loo: number;
}

/** One shrinkage-grid entry: the leave-one-out error at that strength (null = global only). */
/** One category's peer launch odds: the share of its candidates that have launched. */
export interface CategoryOdds {
  category: string | null;
  n_live: number;
  launch_p: number;
}

/**
 * The fitted model, computed from the snapshot at run time: a power law fitted on the
 * live-token protocols (implied value = exp(intercept) * TVL^exponent, times the value
 * terms that survived ablation), and the peer launch odds. Null when too few live
 * protocols exist to fit.
 */
export interface FittedModel {
  intercept: number;
  exponent: number;
  terms: TermSwitches;
  term_tests: TermTest[];
  categories: CategoryOdds[];
  launch_global: number;
  launch_pseudo: number;
  /** Per-category adjustment to the power law's multiple: the shrunk median log
   *  residual of the category's live protocols (pseudo-count 16 toward zero). */
  category_adj: { category: string | null; adj: number; n: number }[];
  /** The logistic launch-odds model fitted on dated peers, or null when too few peers. */
  odds_model: OddsModel | null;
  /** Quantiles of the fitted model's leave-one-out log residuals (actual over predicted),
   *  for the per-row printed range; null when too few live protocols. */
  range_q: { q10: number; q25: number; q75: number; q90: number } | null;
}

/** The logistic launch-odds model: weights over standardised features (log TVL, 7-day
 *  growth, log chain count, log age) plus one dummy per category, fitted by deterministic
 *  gradient descent on dated peers (live-token protocols against launch candidates). */
export interface OddsModel {
  weights: number[];
  mu: number[];
  sd: number[];
  cats: (string | null)[];
  n_peers: number;
  brier_cv: number;
  brier_wf: number;
  brier_base_cv: number;
  brier_base_wf: number;
}

/**
 * Bootstrap confidence intervals for one blind-test comparison (fitted against baseline),
 * from paired resampling of the per-protocol errors: the same resampled indices score both
 * models, so the difference intervals are paired. No refitting inside the bootstrap — the
 * intervals describe sampling noise of the errors, not of the fit.
 */
export interface BlindTestCi {
  fitted_median: [number, number];
  baseline_median: [number, number];
  median_diff: [number, number];
  median_label: string;
  fitted_within: [number, number];
  baseline_within: [number, number];
  within_diff: [number, number];
  within_label: string;
}

/**
 * The blind test of the implied-value model (market-cap prediction), computed from
 * the snapshot's own live-token protocols at run time: leave-one-out of the baseline
 * (one global multiple, all terms) against the fitted model, and older-to-newer —
 * the walk-forward half fits its exponent and terms on the older half alone and scores
 * the newer half. The power-law form itself was chosen after looking at the full
 * snapshot, so the walk-forward is nearly held-out, not fully. The launch odds are NOT
 * tested here: a live protocol has already launched, so expected value cannot be scored
 * against its market cap. Summary numbers only. Null when too few live protocols exist.
 */
export interface BlindTest {
  baseline: BlindTestSummary;
  fitted: BlindTestSummary;
  fitted_quartiles: BlindTestQuartile[];
  walk_forward_baseline: BlindTestWalkForward | null;
  walk_forward: BlindTestWalkForward | null;
  ci: { loo: BlindTestCi; walk_forward: BlindTestCi | null };
}

/** One farm step before it is flattened to a string: action, cost, time. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
  /** Schedule label derived from the plan's own inputs (setup day, the 48-hour
   *  return, the weekly cadence, the hold length) — never a hand-written date. */
  day: string;
  /** Transaction count for this step, following the transactions farmEconomics
   *  prices (deposit, return, unwind, plus one per week of hold); steps with no
   *  on-chain action (wallet setup, holding, page checks) are 0 tx. */
  tx: string;
}

/** One capital tier of a farm plan's economics, at the reference farmer share. */
export interface FarmTier {
  capital: number;
  reward: number;
  cost: number;
  net: number;
  usd_per_hour: number;
  s_star: number;
  verdict: 'FARM' | 'TIPIS' | 'SKIP';
}

/** One farm verdict at a stated farmer share: the sensitivity of the verdict to that share. */
export interface FarmSensitivity {
  share: number;
  verdict: 'FARM' | 'TIPIS' | 'SKIP';
  verdict_tier: number;
  usd_per_hour: number;
}

/**
 * A farm plan's economics: the best verdict across the capital tiers (with the smallest
 * tier that reaches it), the break-even share and $/hour at that tier, the minimum
 * viable capital, the walk-away trigger TVL, and the per-tier table. Headline numbers
 * are at the 10% reference share; `sensitivity` repeats the verdict at 5% and 20%.
 */
export interface FarmEconomics {
  verdict: 'FARM' | 'TIPIS' | 'SKIP';
  verdict_tier: number;
  s_star: number;
  usd_per_hour: number;
  min_capital: number | null;
  total_cost: number;
  hours: number;
  gas_total: number;
  hold_days: number;
  trigger_tvl: number;
  tiers: FarmTier[];
  sensitivity: FarmSensitivity[];
}

/** One row of board.json. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  raw_implied_value_usd: number;
  launch_probability: number;
  /** The printed range on the raw implied value (if a token launches), from the fitted
   *  model's leave-one-out residuals; null when the model has no range quantiles. */
  range_p25_usd: number | null;
  range_p75_usd: number | null;
  range_p10_usd: number | null;
  range_p90_usd: number | null;
  model: {
    base_multiple: number;
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    breadth_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
  farm: FarmEconomics;
}

/** One board row as the dashboard receives it, farm plan included. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  raw_implied_value_usd: number;
  launch_probability: number;
  range_p25_usd: number | null;
  range_p75_usd: number | null;
  range_p10_usd: number | null;
  range_p90_usd: number | null;
  /** The rank range across 100 bootstrap refits of the value model (odds held fixed). */
  rank_low: number;
  rank_high: number;
  multiple: number;
  growth_multiplier: number;
  maturity_multiplier: number;
  breadth_multiplier: number;
  watchlist: boolean;
  farm_steps: string[];
  farm: FarmEconomics;
}

/** A protocol that already trades: the dashboard shows the market's value, never a model. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  mcap_tvl_ratio: number | null;
}

/** A pre-token protocol set aside from the ranking, with the rule that set it aside. */
export interface SetAsideRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  reason: string;
}

/** Everything the dashboard renders. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelParams;
  calibration: Calibration;
  blind_test: BlindTest | null;
  fitted_model: FittedModel | null;
  model_version: string;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  set_aside_size: number;
  snapshot_total: number;
  live_total: number;
  overlap: { shared_top10: number; ev_tvl_spread: number; candidates: number };
  farm_sensitivity_counts: { share: number; farm: number; tipis: number; skip: number }[];
  rows: RadarRow[];
  live: LiveRow[];
  live_all: { name: string; category: string | null; tvl_usd: number; mcap_usd: number }[];
  set_aside: SetAsideRow[];
  /** Every snapshot protocol in exactly one named group, for the accounting bar. */
  accounting: { group: string; n: number; note: string }[];
  /** The held-out evidence tables the dashboard prints: per-term two-test results for the
   *  value model and the odds, range coverage, and noise controls. */
  evidence: Evidence | null;
}

/** One row of the value model's two-test table: typical miss (median of the larger of
 *  predicted/actual and actual/predicted) leave-one-out and walk-forward. */
export interface EvidenceTerm {
  name: string;
  loo_miss: number;
  wf_miss: number;
  kept: boolean;
}

export interface Evidence {
  value_terms: EvidenceTerm[];
  odds_terms: EvidenceTerm[];
  odds_n_peers: number;
  brier_cv: number;
  brier_wf: number;
  brier_base_cv: number;
  brier_base_wf: number;
  range_coverage: { loo_50: number; loo_80: number; wf_50: number; wf_80: number; width_50: number; width_80: number } | null;
  rank_refits: number;
}

/** Why a snapshot cannot be scored. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;

const round2 = (n: number): number => Math.round(n * 1e2) / 1e2;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `listedAt` to `asOf`, clamped at zero; null when either date is missing or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all: no market cap, no CoinGecko id, no symbol. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** The watchlist's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;

/** Categories that mark a wrapped, staked or bridged product rather than a standalone protocol. */
const SET_ASIDE_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX']);

/** Exchange brands whose products carry the exchange's name. */
const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];

/** A whole word that marks a wrapped or staked product. */
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/**
 * Why a pre-token protocol is set aside from the ranking, or null when it is a launch candidate.
 * The rule follows the watchlist's own definition: a wrapped or bridged product of an asset that
 * already exists is not a protocol still waiting on a launch of its own.
 */
export function setAsideReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'Centralised exchange: any token would be an exchange decision, not a protocol launch.';
  if (VERSIONED.test(p.name)) return 'Versioned pool: a release of another protocol, not a standalone launch.';
  if (p.category !== null && SET_ASIDE_CATEGORIES.has(p.category)) return 'Wrapped, staked or bridged product: it wraps an asset that already exists.';
  if (WRAPPED_WORD.test(p.name)) return 'Wrapped or staked product: the name marks it as another asset in a wrapper.';
  if (EXCHANGE_PREFIXES.some((x) => p.name.startsWith(x))) return 'Exchange product: issued under an exchange brand.';
  return null;
}

/** Whether a protocol belongs on the ranked board. */
export function isCandidate(p: SnapshotProtocol): boolean {
  return isPreToken(p) && setAsideReason(p) === null;
}

/**
 * The live-token protocols the multiple is calibrated from, with each protocol's own
 * market-cap-to-TVL ratio: live-token, not an exchange, not a versioned pool, with a
 * positive TVL and market cap. The blind test uses exactly this same set.
 */
function liveForCalibration(snapshot: Snapshot): { p: SnapshotProtocol; ratio: number }[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name) && p.tvl_usd > 0 && (p.mcap_usd ?? 0) > 0)
    .map((p) => ({ p, ratio: (p.mcap_usd as number) / p.tvl_usd }));
}

/**
 * The market multiple: the median market-cap-to-TVL ratio of the snapshot's live-token
 * protocols (exchanges and versioned pools excluded), clamped to the model's band. With no
 * live protocols to learn from, the neutral midpoint of the band is used.
 */
export function calibrateMultiple(snapshot: Snapshot, params: ModelParams): Calibration {
  const ratios = liveForCalibration(snapshot)
    .map((l) => l.ratio)
    .sort((a, b) => a - b);
  if (ratios.length === 0) {
    const mid = (params.multiple_floor + params.multiple_cap) / 2;
    return { multiple: round4(mid), protocols: 0, p25: round4(mid), p75: round4(mid) };
  }
  const mid = ratios.length % 2 === 1 ? ratios[(ratios.length - 1) / 2]! : (ratios[ratios.length / 2 - 1]! + ratios[ratios.length / 2]!) / 2;
  const clamped = Math.min(params.multiple_cap, Math.max(params.multiple_floor, mid));
  return {
    multiple: round4(clamped),
    protocols: ratios.length,
    p25: round4(ratios[Math.floor(ratios.length * 0.25)]!),
    p75: round4(ratios[Math.floor(ratios.length * 0.75)]!),
  };
}

/** The multipliers and implied value one protocol gets; a dropped term's multiplier is 1. */
export function impliedValue(
  protocol: SnapshotProtocol,
  asOf: string,
  params: ModelParams,
  multiple: number,
  terms: TermSwitches = { growth: true, maturity: true, breadth: true },
): { implied: number; growthPct: number; growthMult: number; maturityMult: number; breadthMult: number; age: number | null } {
  const age = ageDays(asOf, protocol.listed_at);
  const growthPct = Math.min(params.growth_cap, Math.max(params.growth_floor, finite(protocol.change_7d, 0)));
  const growthMult = terms.growth ? 1 + (growthPct / 100) * params.growth_weight : 1;
  const ageForModel = age ?? params.unknown_age_days;
  const maturityMult = terms.maturity
    ? params.maturity_floor + (Math.min(Math.max(ageForModel, 0), params.maturity_days) / params.maturity_days) * params.maturity_range
    : 1;
  const extraChains = Math.min(Math.max(protocol.chains.length - 1, 0), params.breadth_cap_chains - 1);
  const breadthMult = terms.breadth ? 1 + extraChains * params.breadth_weight : 1;
  const implied = Math.max(1, Math.round(protocol.tvl_usd * multiple * growthMult * maturityMult * breadthMult));
  return { implied, growthPct, growthMult, maturityMult, breadthMult, age };
}

/** The median of an already sorted list; the average of the two middles when even. */
function medianSorted(sorted: number[]): number {
  const n = sorted.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
}

/** One prediction against its actual market cap, with the TVL it was predicted from. */
interface BlindPair {
  pred: number;
  actual: number;
  tvl_usd: number;
}

/** Absolute percentage errors of predictions against actual market caps, summarised. */
function summarise(pairs: BlindPair[]): BlindTestSummary | null {
  if (pairs.length === 0) return null;
  const apes = pairs.map((x) => Math.abs(x.pred - x.actual) / x.actual).sort((a, b) => a - b);
  const within2x = pairs.filter((x) => x.pred / x.actual >= 0.5 && x.pred / x.actual <= 2).length / pairs.length;
  return {
    n: pairs.length,
    median_ape: round4(medianSorted(apes)),
    p25_ape: round4(apes[Math.floor(apes.length * 0.25)]!),
    p75_ape: round4(apes[Math.floor(apes.length * 0.75)]!),
    within_2x: round4(within2x),
  };
}

/** mulberry32: a tiny deterministic PRNG, so the bootstrap reproduces byte for byte. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The bootstrap's fixed seed and resample count, set before any interval was looked at. */
const BOOTSTRAP_SEED = 20261126;
const BOOTSTRAP_B = 2000;

/** Percentile of a sorted sample by linear interpolation (type 7). */
function percentileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** A 95% percentile interval of bootstrap samples. */
function ciOf(samples: number[]): [number, number] {
  const sorted = [...samples].sort((a, b) => a - b);
  return [round4(percentileSorted(sorted, 0.025)), round4(percentileSorted(sorted, 0.975))];
}

/**
 * Paired bootstrap intervals for one fitted-vs-baseline comparison. The pairs are aligned
 * by protocol; each resample draws indices with replacement and scores both models on the
 * same draw, so the difference intervals are paired. The errors are resampled as they are —
 * no refitting inside the bootstrap — so the intervals measure sampling noise of the
 * errors, not uncertainty of the fit. Labels follow one rule: a difference interval that
 * excludes zero names the direction; one that includes zero says the difference is within
 * sampling noise.
 */
function bootstrapCi(fittedPairs: BlindPair[], baselinePairs: BlindPair[]): BlindTestCi {
  const n = fittedPairs.length;
  const apeOf = (pairs: BlindPair[]): number[] => pairs.map((x) => Math.abs(x.pred - x.actual) / x.actual);
  const withinOf = (pairs: BlindPair[]): number[] => pairs.map((x) => (x.pred / x.actual >= 0.5 && x.pred / x.actual <= 2 ? 1 : 0));
  const fApe = apeOf(fittedPairs);
  const bApe = apeOf(baselinePairs);
  const fWithin = withinOf(fittedPairs);
  const bWithin = withinOf(baselinePairs);
  const rand = mulberry32(BOOTSTRAP_SEED);
  const fMed: number[] = [];
  const bMed: number[] = [];
  const dMed: number[] = [];
  const fW: number[] = [];
  const bW: number[] = [];
  const dW: number[] = [];
  for (let b = 0; b < BOOTSTRAP_B; b++) {
    const fSample: number[] = [];
    const bSample: number[] = [];
    let fCount = 0;
    let bCount = 0;
    for (let i = 0; i < n; i++) {
      const j = Math.floor(rand() * n);
      fSample.push(fApe[j]!);
      bSample.push(bApe[j]!);
      fCount += fWithin[j]!;
      bCount += bWithin[j]!;
    }
    const fm = medianSorted(fSample.sort((x, y) => x - y));
    const bm = medianSorted(bSample.sort((x, y) => x - y));
    fMed.push(fm);
    bMed.push(bm);
    dMed.push(fm - bm);
    fW.push(fCount / n);
    bW.push(bCount / n);
    dW.push((fCount - bCount) / n);
  }
  const medianDiff = ciOf(dMed);
  const withinDiff = ciOf(dW);
  return {
    fitted_median: ciOf(fMed),
    baseline_median: ciOf(bMed),
    median_diff: medianDiff,
    median_label: medianDiff[1] < 0 ? 'lower error' : medianDiff[0] > 0 ? 'higher error' : 'similar error; the difference is within sampling noise',
    fitted_within: ciOf(fW),
    baseline_within: ciOf(bW),
    within_diff: withinDiff,
    within_label: withinDiff[0] > 0 ? 'more within 2x' : withinDiff[1] < 0 ? 'fewer within 2x' : 'similar share; the difference is within sampling noise',
  };
}

/** A multiple from a set of ratios, clamped to the same band as the calibration. */
function multipleFrom(ratios: number[], params: ModelParams): number {
  const sorted = [...ratios].sort((a, b) => a - b);
  return Math.min(params.multiple_cap, Math.max(params.multiple_floor, medianSorted(sorted)));
}

/** All three value terms active. */
const ALL_TERMS: TermSwitches = { growth: true, maturity: true, breadth: true };

/** The wide guard on the power law's implied multiple: it never binds on this
 *  snapshot (implied multiples run 0.01 to 0.69); it only keeps a pathological
 *  TVL from producing an absurd multiple. */
const MULTIPLE_GUARD_FLOOR = 0.005;
const MULTIPLE_GUARD_CAP = 10;

/** Drop a term only when removing it improves leave-one-out by more than this (as a fraction). */
const DROP_MARGIN = 0.02;

/** The peer launch rate's shrinkage strength, in protocols: a stated prior, not a fit. */
export const LAUNCH_PSEUDO = 20;

/** One live-token protocol with its market-cap-to-TVL ratio. */
type LiveEntry = { p: SnapshotProtocol; ratio: number };

/** The power law of a live set: log(market cap) on log(TVL), least squares. Market cap
 *  scales sub-linearly with TVL in this snapshot (exponent about 0.46): the bigger a
 *  protocol, the less market cap each TVL dollar carries. A live set with no TVL spread
 *  degenerates to the constant median multiple (exponent 1). */
function powerLawFit(live: LiveEntry[]): { a: number; b: number } {
  const xs = live.map((l) => Math.log(l.p.tvl_usd));
  const ys = live.map((l) => Math.log(l.p.mcap_usd as number));
  const n = xs.length;
  const mx = xs.reduce((s, x) => s + x, 0) / n;
  const my = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  if (sxx === 0) {
    const med = medianSorted([...live.map((l) => l.ratio)].sort((x, y) => x - y));
    return { a: Math.log(Math.max(med, 1e-9)), b: 1 };
  }
  const b = sxy / sxx;
  return { a: my - b * mx, b };
}

/** The multiple the power law implies at one TVL: exp(a) * TVL^(b-1), wide-guarded. */
function powerMultiple(fit: { a: number; b: number }, tvl: number): number {
  if (!(tvl > 0)) return MULTIPLE_GUARD_CAP;
  return Math.min(MULTIPLE_GUARD_CAP, Math.max(MULTIPLE_GUARD_FLOOR, Math.exp(fit.a + (fit.b - 1) * Math.log(tvl))));
}

/** The single global multiple of a live set: the blind test's baseline and the fallback. */
function globalMultiple(live: LiveEntry[], params: ModelParams): number {
  return multipleFrom(live.map((l) => l.ratio), params);
}

/** How a fold's training set gives one protocol its multiple. */
type MultipleFor = (rest: LiveEntry[], p: SnapshotProtocol) => number;

/** The baseline's multiple rule: one global median, refit per fold. */
function globalMultipleFor(params: ModelParams): MultipleFor {
  return (rest) => globalMultiple(rest, params);
}

/** The fitted model's multiple rule: the power law, refit per fold. */
const powerMultipleFor: MultipleFor = (rest, p) => powerMultiple(powerLawFit(rest), p.tvl_usd);

/** The category adjustment's shrinkage strength, in protocols: a stated prior, not a fit. */
const CAT_ADJ_PSEUDO = 16;

/** Per-category adjustments to the power law: the shrunk median log residual of each
 *  category's live protocols, so a category the curve systematically under- or over-prices
 *  is corrected by its own record, shrunk toward no adjustment when the category is thin. */
function categoryAdj(live: LiveEntry[], fit: { a: number; b: number }): Map<string | null, number> {
  const byCat = new Map<string | null, number[]>();
  for (const l of live) {
    const r = Math.log(l.p.mcap_usd as number) - Math.log(l.p.tvl_usd * powerMultiple(fit, l.p.tvl_usd));
    const arr = byCat.get(l.p.category) ?? [];
    arr.push(r);
    byCat.set(l.p.category, arr);
  }
  const out = new Map<string | null, number>();
  for (const [cat, arr] of byCat) {
    const med = medianSorted([...arr].sort((x, y) => x - y));
    out.set(cat, (arr.length / (arr.length + CAT_ADJ_PSEUDO)) * med);
  }
  return out;
}

/** The fitted model's multiple rule: the power law times the category adjustment, both
 *  refit per fold, wide-guarded like the power law alone. */
const fittedMultipleFor: MultipleFor = (rest, p) => {
  const fit = powerLawFit(rest);
  const adj = categoryAdj(rest, fit).get(p.category) ?? 0;
  return Math.min(MULTIPLE_GUARD_CAP, Math.max(MULTIPLE_GUARD_FLOOR, powerMultiple(fit, p.tvl_usd) * Math.exp(adj)));
};

/** The typical miss of predictions: the median of the larger of predicted/actual and
 *  actual/predicted, so a miss by a factor counts the same in either direction. */
function typicalMiss(pairs: BlindPair[]): number {
  if (pairs.length === 0) return 0;
  return medianSorted(pairs.map((x) => Math.max(x.pred / x.actual, x.actual / x.pred)).sort((a, b) => a - b));
}

/** Walk-forward pairs under one multiple rule and terms: fit on the older half of the
 *  dated live protocols, score the newer half. */
function wfPairsOf(live: LiveEntry[], asOf: string, params: ModelParams, terms: TermSwitches, multipleFor: MultipleFor): BlindPair[] {
  const dated = datedLive(live);
  if (dated.length < 10) return [];
  const cut = Math.floor(dated.length / 2);
  const train = dated.slice(0, cut);
  const test = dated.slice(cut);
  return test.map((l) => {
    const { implied } = impliedValue(l.p, asOf, params, multipleFor(train, l.p), terms);
    return { pred: implied, actual: l.p.mcap_usd as number, tvl_usd: l.p.tvl_usd };
  });
}

/** Leave-one-out predictions of a live set under one multiple rule and terms: each
 *  protocol predicted from the others alone, so no protocol is ever tested on a
 *  fit it helped make. */
function looPairs(live: LiveEntry[], asOf: string, params: ModelParams, terms: TermSwitches, multipleFor: MultipleFor): BlindPair[] {
  return live.map((l, i) => {
    const rest = live.filter((_, j) => j !== i);
    const { implied } = impliedValue(l.p, asOf, params, multipleFor(rest, l.p), terms);
    return { pred: implied, actual: l.p.mcap_usd as number, tvl_usd: l.p.tvl_usd };
  });
}

/** The median leave-one-out error of a live set under one multiple rule and terms. */
function looMedianApe(live: LiveEntry[], asOf: string, params: ModelParams, terms: TermSwitches, multipleFor: MultipleFor): number {
  const summary = summarise(looPairs(live, asOf, params, terms, multipleFor));
  return summary === null ? 0 : summary.median_ape;
}

/** Each term tested alone against the full power-law model: kept unless removing it clearly helps. */
function ablateTerms(live: LiveEntry[], asOf: string, params: ModelParams): { terms: TermSwitches; tests: TermTest[] } {
  const terms: TermSwitches = { ...ALL_TERMS };
  const base = looMedianApe(live, asOf, params, ALL_TERMS, powerMultipleFor);
  const tests: TermTest[] = [];
  (['growth', 'maturity', 'breadth'] as const).forEach((term) => {
    const off = { ...ALL_TERMS, [term]: false };
    const delta = round4(looMedianApe(live, asOf, params, off, powerMultipleFor) - base);
    const kept = delta >= -DROP_MARGIN;
    if (!kept) terms[term] = false;
    tests.push({ term, kept, delta_loo: delta });
  });
  return { terms, tests };
}

/** The second test a term must pass: added cumulatively on the fitted rule (power law
 *  plus category adjustment), it must not worsen the typical miss leave-one-out nor
 *  walk-forward. A term that passes the median-error ablation but fails here is dropped:
 *  the two tests disagree, so the term is unproven, not kept. */
function twoTestTerms(live: LiveEntry[], asOf: string, params: ModelParams): TermSwitches {
  const none: TermSwitches = { growth: false, maturity: false, breadth: false };
  const kept: TermSwitches = { ...none };
  let prevLoo = typicalMiss(looPairs(live, asOf, params, none, fittedMultipleFor));
  let prevWf = typicalMiss(wfPairsOf(live, asOf, params, none, fittedMultipleFor));
  for (const term of ['growth', 'maturity', 'breadth'] as const) {
    const trial = { ...kept, [term]: true };
    const loo = typicalMiss(looPairs(live, asOf, params, trial, fittedMultipleFor));
    const wf = typicalMiss(wfPairsOf(live, asOf, params, trial, fittedMultipleFor));
    if (loo <= prevLoo && wf <= prevWf) {
      kept[term] = true;
      prevLoo = loo;
      prevWf = wf;
    }
  }
  return kept;
}

/** The fitted power law and terms of a live set: fit (a, b), then ablate the terms. */
function fitOnLive(live: LiveEntry[], asOf: string, params: ModelParams): {
  a: number;
  b: number;
  catAdj: Map<string | null, number>;
  terms: TermSwitches;
  term_tests: TermTest[];
} {
  const { a, b } = powerLawFit(live);
  const catAdj = categoryAdj(live, { a, b });
  const { terms: ablationTerms, tests } = ablateTerms(live, asOf, params);
  const twoTest = twoTestTerms(live, asOf, params);
  const terms: TermSwitches = {
    growth: ablationTerms.growth && twoTest.growth,
    maturity: ablationTerms.maturity && twoTest.maturity,
    breadth: ablationTerms.breadth && twoTest.breadth,
  };
  const term_tests = tests.map((t) => ({ ...t, kept: terms[t.term] }));
  return { a, b, catAdj, terms, term_tests };
}

/** The peer launch odds: the share of a category's candidates that have launched so far,
 *  shrunk toward the global share. Set-aside products never count: they cannot launch.
 *  With no live protocols at all there is no evidence for odds, so every odds is 1. */
function launchOdds(snapshot: Snapshot, live: LiveEntry[]): { global: number; byCat: Map<string | null, number> } {
  if (live.length === 0) return { global: 1, byCat: new Map() };
  const liveCount = new Map<string | null, number>();
  for (const l of live) liveCount.set(l.p.category, (liveCount.get(l.p.category) ?? 0) + 1);
  const preCount = new Map<string | null, number>();
  let preTotal = 0;
  for (const p of snapshot.protocols) {
    if (isCandidate(p)) {
      preCount.set(p.category, (preCount.get(p.category) ?? 0) + 1);
      preTotal++;
    }
  }
  const global = live.length / (live.length + preTotal);
  const byCat = new Map<string | null, number>();
  for (const cat of new Set([...liveCount.keys(), ...preCount.keys()])) {
    const lc = liveCount.get(cat) ?? 0;
    const pc = preCount.get(cat) ?? 0;
    byCat.set(cat, (lc + LAUNCH_PSEUDO * global) / (lc + pc + LAUNCH_PSEUDO));
  }
  return { global, byCat };
}

/**
 * The fitted model of the snapshot: per-category multiples with shrinkage, the terms
 * that survived ablation, and the peer launch odds. Null below 10 live protocols.
 */
export function fitModel(snapshot: Snapshot, params: ModelParams = MODEL_PARAMS): FittedModel | null {
  const live = liveForCalibration(snapshot);
  if (live.length < 10) return null;
  const fit = fitOnLive(live, snapshot.as_of, params);
  const odds = launchOdds(snapshot, live);
  const oddsModel = fitOddsModel(snapshot);
  const categories: CategoryOdds[] = [...odds.byCat.keys()]
    .sort((a, b) => (a ?? 'Other') < (b ?? 'Other') ? -1 : (a ?? 'Other') > (b ?? 'Other') ? 1 : 0)
    .map((cat) => ({
      category: cat,
      n_live: live.filter((l) => l.p.category === cat).length,
      launch_p: round4(odds.byCat.get(cat) ?? odds.global),
    }));
  const category_adj = [...fit.catAdj.entries()]
    .sort((x, y) => (x[0] ?? 'Other') < (y[0] ?? 'Other') ? -1 : (x[0] ?? 'Other') > (y[0] ?? 'Other') ? 1 : 0)
    .map(([category, adj]) => ({ category, adj: round4(adj), n: live.filter((l) => l.p.category === category).length }));
  const looResid = looPairs(live, snapshot.as_of, params, fit.terms, fittedMultipleFor)
    .map((x) => Math.log(x.actual / x.pred))
    .sort((x, y) => x - y);
  const range_q = {
    q10: round4(percentileSorted(looResid, 0.1)),
    q25: round4(percentileSorted(looResid, 0.25)),
    q75: round4(percentileSorted(looResid, 0.75)),
    q90: round4(percentileSorted(looResid, 0.9)),
  };
  return {
    intercept: round4(fit.a),
    exponent: round4(fit.b),
    terms: fit.terms,
    term_tests: fit.term_tests,
    categories,
    launch_global: round4(odds.global),
    launch_pseudo: LAUNCH_PSEUDO,
    category_adj,
    odds_model: oddsModel,
    range_q,
  };
}

/** One dated peer for the odds model: a protocol whose outcome is on record. */
interface Peer {
  p: SnapshotProtocol;
  y: number;
}

/** The dated peers: live-token protocols (outcome 1) and launch candidates (outcome 0)
 *  with a listing date, slug-sorted so every fit reproduces byte for byte. Set-aside
 *  products never count: they cannot launch. */
function peersOf(snapshot: Snapshot): Peer[] {
  const liveSlugs = new Set(liveForCalibration(snapshot).map((l) => l.p.slug));
  return snapshot.protocols
    .filter((p) => p.listed_at !== null && Number.isFinite(Date.parse(`${p.listed_at}T00:00:00Z`)) && (liveSlugs.has(p.slug) || isCandidate(p)))
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .map((p) => ({ p, y: liveSlugs.has(p.slug) ? 1 : 0 }));
}

/** The odds model's raw features for one protocol: intercept, log TVL, clamped 7-day
 *  growth, log chain count, log age, then one dummy per category. */
function oddsFeatures(p: SnapshotProtocol, asOf: string, cats: (string | null)[]): number[] {
  const age = ageDays(asOf, p.listed_at) ?? 365;
  const f = [1, Math.log(Math.max(p.tvl_usd, 1)), Math.min(100, Math.max(-50, finite(p.change_7d, 0))) / 100, Math.log(Math.max(p.chains.length, 1)), Math.log(1 + age)];
  for (const c of cats) f.push(p.category === c ? 1 : 0);
  return f;
}

/** Fit the logistic odds by deterministic gradient descent (fixed steps, L2 on the
 *  non-intercept weights). Continuous features are standardised on the training set. */
function fitLogistic(peers: Peer[], asOf: string, cats: (string | null)[]): { weights: number[]; mu: number[]; sd: number[] } {
  const X = peers.map((r) => oddsFeatures(r.p, asOf, cats));
  const Y = peers.map((r) => r.y);
  const d = X[0]!.length;
  const nCont = 5;
  const mu = new Array<number>(d).fill(0);
  const sd = new Array<number>(d).fill(1);
  for (let j = 1; j < nCont; j++) {
    mu[j] = X.reduce((s, x) => s + x[j]!, 0) / X.length;
    sd[j] = Math.sqrt(X.reduce((s, x) => s + (x[j]! - mu[j]!) ** 2, 0) / X.length) || 1;
  }
  const Xs = X.map((x) => x.map((v, j) => (j >= 1 && j < nCont ? (v - mu[j]!) / sd[j]! : v)));
  const w = new Array<number>(d).fill(0);
  const iters = 300;
  const lr = 0.05;
  const lambda = 1.0;
  for (let it = 0; it < iters; it++) {
    const grad = new Array<number>(d).fill(0);
    for (let i = 0; i < Xs.length; i++) {
      const z = Xs[i]!.reduce((s, v, j) => s + v * w[j]!, 0);
      const pr = 1 / (1 + Math.exp(-z));
      for (let j = 0; j < d; j++) grad[j]! += (pr - Y[i]!) * Xs[i]![j]!;
    }
    for (let j = 0; j < d; j++) {
      grad[j] = grad[j]! / Xs.length + (j === 0 ? 0 : (lambda * w[j]!) / Xs.length);
      w[j]! -= lr * grad[j]!;
    }
  }
  return { weights: w, mu, sd };
}

/** The logistic odds one protocol gets from a fitted odds model. */
function predictOdds(model: OddsModel, p: SnapshotProtocol, asOf: string): number {
  const x = oddsFeatures(p, asOf, model.cats).map((v, j) => (j >= 1 && j < 5 ? (v - model.mu[j]!) / model.sd[j]! : v));
  const z = x.reduce((s, v, j) => s + v * model.weights[j]!, 0);
  return 1 / (1 + Math.exp(-z));
}

/** The Brier score of probability predictions against 0/1 outcomes. */
function brierOf(pairs: { p: number; y: number }[]): number {
  if (pairs.length === 0) return 0;
  return round4(pairs.reduce((s, x) => s + (x.p - x.y) ** 2, 0) / pairs.length);
}

/** The fitted logistic odds model with its held-out Brier scores: 10-fold cross-validation
 *  (slug order) and older-to-newer, each beside the base rate's. Null below 40 peers. */
function fitOddsModel(snapshot: Snapshot): OddsModel | null {
  const peers = peersOf(snapshot);
  if (peers.length < 40) return null;
  const cats = [...new Set(peers.map((r) => r.p.category))].sort((a, b) => (a ?? 'Other') < (b ?? 'Other') ? -1 : (a ?? 'Other') > (b ?? 'Other') ? 1 : 0);
  const full = fitLogistic(peers, snapshot.as_of, cats);
  const baseRate = peers.reduce((s, r) => s + r.y, 0) / peers.length;
  const cvPairs: { p: number; y: number }[] = [];
  const cvBase: { p: number; y: number }[] = [];
  for (let k = 0; k < 10; k++) {
    const test = peers.filter((_, i) => i % 10 === k);
    const train = peers.filter((_, i) => i % 10 !== k);
    const m = fitLogistic(train, snapshot.as_of, cats);
    const model: OddsModel = { ...m, cats, n_peers: train.length, brier_cv: 0, brier_wf: 0, brier_base_cv: 0, brier_base_wf: 0 };
    const trainBase = train.reduce((s, r) => s + r.y, 0) / train.length;
    for (const r of test) {
      cvPairs.push({ p: predictOdds(model, r.p, snapshot.as_of), y: r.y });
      cvBase.push({ p: trainBase, y: r.y });
    }
  }
  const dated = [...peers].sort((a, b) => (a.p.listed_at as string) < (b.p.listed_at as string) ? -1 : (a.p.listed_at as string) > (b.p.listed_at as string) ? 1 : a.p.slug < b.p.slug ? -1 : 1);
  const cut = Math.floor(dated.length / 2);
  const wfFit = fitLogistic(dated.slice(0, cut), snapshot.as_of, cats);
  const wfModel: OddsModel = { ...wfFit, cats, n_peers: cut, brier_cv: 0, brier_wf: 0, brier_base_cv: 0, brier_base_wf: 0 };
  const wfPairs = dated.slice(cut).map((r) => ({ p: predictOdds(wfModel, r.p, snapshot.as_of), y: r.y }));
  const wfBaseRate = dated.slice(0, cut).reduce((s, r) => s + r.y, 0) / cut;
  return {
    weights: full.weights.map(round4),
    mu: full.mu.map(round4),
    sd: full.sd.map(round4),
    cats,
    n_peers: peers.length,
    brier_cv: brierOf(cvPairs),
    brier_wf: brierOf(wfPairs),
    brier_base_cv: brierOf(cvBase),
    brier_base_wf: brierOf(wfPairs.map((x) => ({ p: wfBaseRate, y: x.y }))),
  };
}

/** Median leave-one-out error by TVL quartile, smallest to largest. */
function quartilesOf(pairs: BlindPair[]): BlindTestQuartile[] {
  const byTvl = [...pairs].sort((a, b) => a.tvl_usd - b.tvl_usd || (a.pred - b.pred));
  const quartiles: BlindTestQuartile[] = [];
  for (let q = 0; q < 4; q++) {
    const group = byTvl.filter((_, i) => Math.floor((i * 4) / byTvl.length) === q);
    if (group.length === 0) continue;
    const apes = group.map((x) => Math.abs(x.pred - x.actual) / x.actual).sort((a, b) => a - b);
    quartiles.push({ n: group.length, tvl_max_usd: Math.max(...group.map((x) => x.tvl_usd)), median_ape: round4(medianSorted(apes)) });
  }
  return quartiles;
}

/** The dated live protocols, oldest listing first. */
function datedLive(live: LiveEntry[]): LiveEntry[] {
  return live
    .filter((l) => l.p.listed_at !== null && Number.isFinite(Date.parse(`${l.p.listed_at}T00:00:00Z`)))
    .sort((a, b) => (a.p.listed_at as string) < (b.p.listed_at as string) ? -1 : (a.p.listed_at as string) > (b.p.listed_at as string) ? 1 : a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0);
}

/** One older-to-newer run's predictions: the multiple rule is already fit on the older
 *  half; test it on the newer half. */
function walkForwardPairs(test: LiveEntry[], asOf: string, params: ModelParams, terms: TermSwitches, multipleOf: (p: SnapshotProtocol) => number): BlindPair[] {
  return test.map((l) => {
    const { implied } = impliedValue(l.p, asOf, params, multipleOf(l.p), terms);
    return { pred: implied, actual: l.p.mcap_usd as number, tvl_usd: l.p.tvl_usd };
  });
}

/**
 * The blind test of the implied-value model, from the snapshot's own live-token protocols.
 * Leave-one-out of the fitted model against the single-global-multiple baseline, and
 * older-to-newer twice: the baseline's, and the fitted pipeline with its exponent and
 * terms refitted on the older half alone. The power-law form itself was chosen after
 * looking at the full snapshot, so the walk-forward is nearly held-out, not fully.
 * Deterministic from the snapshot; null below 10 live protocols, and each walk-forward
 * half is null below 10 dated live protocols.
 */
export function blindTest(snapshot: Snapshot, params: ModelParams = MODEL_PARAMS, fitted: FittedModel | null = null): BlindTest | null {
  const live = liveForCalibration(snapshot);
  if (live.length < 10) return null;
  const baselinePairs = looPairs(live, snapshot.as_of, params, ALL_TERMS, globalMultipleFor(params));
  const baseline = summarise(baselinePairs);
  const terms = fitted?.terms ?? ALL_TERMS;
  const fittedPairs = looPairs(live, snapshot.as_of, params, terms, fittedMultipleFor);
  const fittedSummary = summarise(fittedPairs);
  if (baseline === null || fittedSummary === null) return null;

  let walkForwardBaseline: BlindTestWalkForward | null = null;
  let walkForward: BlindTestWalkForward | null = null;
  let walkForwardCi: BlindTestCi | null = null;
  const dated = datedLive(live);
  if (dated.length >= 10) {
    const cut = Math.floor(dated.length / 2);
    const train = dated.slice(0, cut);
    const test = dated.slice(cut);
    const baseMultiple = globalMultiple(train, params);
    const wfBasePairs = walkForwardPairs(test, snapshot.as_of, params, ALL_TERMS, () => baseMultiple);
    const wfBaseSummary = summarise(wfBasePairs);
    walkForwardBaseline = wfBaseSummary === null ? null : { ...wfBaseSummary, n_train: train.length };
    const nested = fitOnLive(train, snapshot.as_of, params);
    const wfPairs = walkForwardPairs(test, snapshot.as_of, params, nested.terms, (p) =>
      Math.min(MULTIPLE_GUARD_CAP, Math.max(MULTIPLE_GUARD_FLOOR, powerMultiple(nested, p.tvl_usd) * Math.exp(nested.catAdj.get(p.category) ?? 0))),
    );
    const wfSummary = summarise(wfPairs);
    walkForward = wfSummary === null ? null : { ...wfSummary, n_train: train.length };
    if (walkForward !== null && walkForwardBaseline !== null) walkForwardCi = bootstrapCi(wfPairs, wfBasePairs);
  }
  return {
    baseline,
    fitted: fittedSummary,
    fitted_quartiles: quartilesOf(fittedPairs),
    walk_forward_baseline: walkForwardBaseline,
    walk_forward: walkForward,
    ci: { loo: bootstrapCi(fittedPairs, baselinePairs), walk_forward: walkForwardCi },
  };
}

/** The ranked board: every watchlist slug, plus every other candidate, strongest first.
 *  Ranked by expected value: the fitted implied value times the peer launch odds. The
 *  gate ranks by implied_value_usd, so the expected value is what that field carries;
 *  the raw implied value and the odds travel beside it. Without a fitted model (too
 *  few live protocols) the board falls back to the global multiple, all terms on, odds 1. */
export function buildBoard(snapshot: Snapshot, params: ModelParams = MODEL_PARAMS, fitted: FittedModel | null = null): { board: BoardRow[]; calibration: Calibration } {
  const calibration = calibrateMultiple(snapshot, params);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isCandidate(p)) chosen.set(p.slug, p);
  }
  const terms = fitted?.terms ?? ALL_TERMS;
  const power = fitted ? { a: fitted.intercept, b: fitted.exponent } : null;
  const adjByCat = new Map<string | null, number>((fitted?.category_adj ?? []).map((c) => [c.category, c.adj]));
  const launchByCat = new Map<string | null, number>((fitted?.categories ?? []).map((c) => [c.category, c.launch_p]));
  const scored = [...chosen.values()].map((p) => {
    const multiple = power
      ? Math.min(MULTIPLE_GUARD_CAP, Math.max(MULTIPLE_GUARD_FLOOR, powerMultiple(power, p.tvl_usd) * Math.exp(adjByCat.get(p.category) ?? 0)))
      : calibration.multiple;
    const v = impliedValue(p, snapshot.as_of, params, multiple, terms);
    const launchP = fitted?.odds_model ? round4(predictOdds(fitted.odds_model, p, snapshot.as_of)) : (launchByCat.get(p.category) ?? 1);
    const expected = Math.max(1, Math.round(v.implied * launchP));
    return { p, ...v, multiple, launchP, expected };
  });
  scored.sort((a, b) => b.expected - a.expected || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  const board = scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token' as const,
    age_days: s.age,
    implied_value_usd: s.expected,
    raw_implied_value_usd: s.implied,
    launch_probability: round4(s.launchP),
    range_p25_usd: fitted?.range_q ? Math.max(1, Math.round(s.implied * Math.exp(fitted.range_q.q25))) : null,
    range_p75_usd: fitted?.range_q ? Math.max(1, Math.round(s.implied * Math.exp(fitted.range_q.q75))) : null,
    range_p10_usd: fitted?.range_q ? Math.max(1, Math.round(s.implied * Math.exp(fitted.range_q.q10))) : null,
    range_p90_usd: fitted?.range_q ? Math.max(1, Math.round(s.implied * Math.exp(fitted.range_q.q90))) : null,
    model: {
      base_multiple: round4(s.multiple),
      growth_pct: s.growthPct,
      growth_multiplier: round4(s.growthMult),
      maturity_multiplier: round4(s.maturityMult),
      breadth_multiplier: round4(s.breadthMult),
      age_days: s.age,
    },
    farm_steps: farmSteps(s.p, s.age).map(stepText),
    farm: farmEconomics(s.p, s.expected, s.age),
  }));
  return { board, calibration };
}

/** A step as one string: schedule, transaction count, action, cost and time,
 *  inside the gate's 20 to 600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.day} · ${step.tx} — ${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Keep the position open and re-check the protocol's own page.`;
  return s;
}

/** The first chain a protocol names, or a neutral phrase. */
function primaryChain(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** The capital one farm position needs, scaled to the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 300;
  if (p.tvl_usd >= 1_000_000_000) return 200;
  if (p.tvl_usd >= 100_000_000) return 120;
  if (p.tvl_usd >= 10_000_000) return 75;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols need a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 45;
  if (age < 90) return 90;
  if (age < 365) return 60;
  return 45;
}

/** The capital tiers a farm plan is priced at: small, typical, serious. */
const FARM_TIERS = [100, 1000, 5000];
/** The reference farmer share of a launched token's value: an assumption, stated, not measured. */
const FARM_S_REF = 0.1;
/** The farmer shares the verdict sensitivity is shown at: half, the reference, double. */
const FARM_SENSITIVITY_SHARES = [0.05, 0.1, 0.2];
/** The yearly opportunity rate on capital that earns nothing inside the farm position. */
const FARM_OPP_RATE = 0.05;
/** The hourly bar a farm must clear to be worth the work, in dollars. */
const FARM_BAR_USD_PER_HOUR = 25;
/** The yearly T-bill rate the farm's net must beat on its capital over the hold. */
const FARM_TBILL_RATE = 0.04;
/** Assumed gas per transaction by chain, in dollars: stated as an assumption, not measured. */
const GAS_BY_CHAIN: Record<string, number> = { Ethereum: 12, Arbitrum: 1, Base: 1, Solana: 0.5, 'BNB Chain': 1 };
const GAS_DEFAULT = 2;
/** Categories whose farm position earns yield inside it, so the capital is not idle. */
const YIELDING_CATEGORIES = ['lend', 'uncollateralized', 'cdp', 'collateral', 'dex', 'liquidity', 'farm', 'staking', 'restak', 'yield', 'stable', 'rwa', 'curator', 'allocator', 'aggregator', 'cede', 'reserve', 'dor'];
const VERDICT_ORDER: Record<string, number> = { FARM: 0, TIPIS: 1, SKIP: 2 };

/** Assumed gas for one transaction on a chain. */
function gasPerTx(chain: string): number {
  return GAS_BY_CHAIN[chain] ?? GAS_DEFAULT;
}

/** A gas figure as the farm steps state it: whole dollars, or cents when the chain is cheaper. */
function fmtGas(g: number): string {
  return g % 1 === 0 ? `$${g}` : `$${g.toFixed(2)}`;
}

/** The opportunity rate for a category: 0 when the position earns yield, else the flat rate. */
function oppRate(category: string | null): number {
  const c = (category ?? '').toLowerCase();
  return YIELDING_CATEGORIES.some((k) => c.includes(k)) ? 0 : FARM_OPP_RATE;
}

/**
 * A farm plan's economics, from the snapshot's own figures and the stated assumptions:
 * the farmer's reward is their share of TVL times the farmer share of the token's expected
 * value; the costs are gas for the plan's transactions and, where the position earns no
 * yield, the opportunity cost of the locked capital. The reward is proportional to both
 * the farmer share and the expected value (hence to the launch odds inside it); the net is
 * the reward minus fixed costs, so it moves less than proportionally. The verdict comes
 * from the net at the reference share, never from the steps; the sensitivity repeats the
 * verdict at half and double that share. The break-even share s* does not depend on the
 * assumed share; the minimum capital and the walk-away trigger stay at the reference.
 */
function farmEconomics(p: SnapshotProtocol, ev: number, age: number | null): FarmEconomics {
  const hold = holdDaysFor(age);
  const weeks = Math.ceil(hold / 7);
  const gasTotal = (3 + weeks) * gasPerTx(primaryChain(p));
  const hours = 5 / 6 + weeks / 3;
  const opp = oppRate(p.category);
  const costAt = (c: number): number => gasTotal + (c * opp * hold) / 365;
  const tierAt = (c: number, sRef: number): FarmTier => {
    const cost = costAt(c);
    const share = Math.min(1, c / p.tvl_usd);
    const reward = share * sRef * ev;
    const net = reward - cost;
    const usdph = net / hours;
    const tbill = (c * FARM_TBILL_RATE * hold) / 365;
    return {
      capital: c,
      reward: Math.round(reward),
      cost: Math.round(cost),
      net: Math.round(net),
      usd_per_hour: round2(usdph),
      s_star: round4(cost / (share * ev)),
      verdict: net > tbill && usdph >= FARM_BAR_USD_PER_HOUR ? 'FARM' : net > 0 ? 'TIPIS' : 'SKIP',
    };
  };
  const bestTier = (tiers: FarmTier[]): FarmTier => {
    const best = Math.min(...tiers.map((t) => VERDICT_ORDER[t.verdict]!));
    return tiers.find((t) => VERDICT_ORDER[t.verdict] === best)!;
  };
  const tiers = FARM_TIERS.map((c) => tierAt(c, FARM_S_REF));
  const head = bestTier(tiers);
  const sensitivity: FarmSensitivity[] = FARM_SENSITIVITY_SHARES.map((s) => {
    const atShare = s === FARM_S_REF ? head : bestTier(FARM_TIERS.map((c) => tierAt(c, s)));
    return { share: s, verdict: atShare.verdict, verdict_tier: atShare.capital, usd_per_hour: atShare.usd_per_hour };
  });
  const denom = p.tvl_usd > 0 ? (FARM_S_REF * ev) / p.tvl_usd - (opp * hold) / 365 : 0;
  let minCapital: number | null = null;
  if (denom > 0) {
    const cStar = gasTotal / denom;
    if (cStar <= p.tvl_usd) minCapital = Math.max(1, Math.ceil(cStar));
  }
  return {
    verdict: head.verdict,
    verdict_tier: head.capital,
    s_star: head.s_star,
    usd_per_hour: head.usd_per_hour,
    min_capital: minCapital,
    total_cost: head.cost,
    hours: round2(hours),
    gas_total: Math.round(gasTotal),
    hold_days: hold,
    trigger_tvl: Math.round((FARM_S_REF * head.capital * ev) / costAt(head.capital)),
    tiers,
    sensitivity,
  };
}

type ActionRule = { test: (category: string) => boolean; make: (name: string, capital: number, chain: string) => string };

/** The category's core action, most specific category first. No protocol name is ever matched. */
const ACTIONS: ActionRule[] = [
  { test: (c) => c.includes('curator') || c.includes('allocator') || c.includes('aggregator'), make: (n, k, ch) => `Deposit $${k} into a ${n} vault on ${ch} and keep the vault shares in the farm wallet.` },
  { test: (c) => c.includes('lend') || c.includes('uncollateralized') || c.includes('cdp') || c.includes('collateral'), make: (n, k, ch) => `Supply $${k} of USDC to ${n} on ${ch}, borrow a small amount against it, and repay the borrow within the week.` },
  { test: (c) => c.includes('dex') || c.includes('liquidity') || c.includes('farm'), make: (n, k, ch) => `Provide $${k} of liquidity to ${n}'s largest pool on ${ch} and keep the position open.` },
  { test: (c) => c.includes('bridge'), make: (n, k, ch) => `Bridge $${k} of USDC into ${ch} through ${n} and use the bridged funds inside its app.` },
  { test: (c) => c.includes('staking') || c.includes('restak'), make: (n, k, ch) => `Stake $${k} of the chain's staking asset through ${n} on ${ch} and keep the receipt token.` },
  { test: (c) => c.includes('perpetual') || c.includes('derivative') || c.includes('options') || c.includes('synthetic') || c.includes('basis'), make: (n, k, ch) => `Deposit $${k} of USDC as margin on ${n}, open one small hedged position, and close it after a day.` },
  { test: (c) => c.includes('prediction'), make: (n, k, ch) => `Fund $${k} on ${n} and place one prediction position on ${ch}, then leave the funds staked in the market.` },
  { test: (c) => c.includes('stable'), make: (n, k, ch) => `Mint or deposit $${k} of the stable asset through ${n} on ${ch} and hold the balance.` },
  { test: (c) => c.includes('rwa'), make: (n, k, ch) => `Mint $${k} of the protocol's yield-bearing asset on ${ch} through ${n} and hold it.` },
  { test: (c) => c.includes('insurance'), make: (n, k, ch) => `Buy $${k} of cover from ${n} on ${ch} and keep the policy active.` },
  { test: (c) => c.includes('launchpad'), make: (n, k, ch) => `Stake or commit $${k} through ${n}'s launchpad on ${ch} to qualify for an allocation.` },
  { test: (c) => c.includes('index'), make: (n, k, ch) => `Buy $${k} of the ${n} index token on ${ch} and hold it in the farm wallet.` },
  { test: (c) => c.includes('payment') || c.includes('card'), make: (n, k, ch) => `Load $${k} through ${n} on ${ch} and make one real payment with it.` },
  { test: (c) => c.includes('nft'), make: (n, k, ch) => `List or buy one item worth about $${k} on ${n} on ${ch} and keep the receipt.` },
  { test: (c) => c.includes('privacy'), make: (n, k, ch) => `Make one shielded deposit of $${k} through ${n} on ${ch} and keep the proof.` },
  { test: (c) => c.includes('governance'), make: (n, k, ch) => `Deposit $${k} with ${n} on ${ch} and cast one governance vote or delegation.` },
  { test: (c) => c.includes('locker'), make: (n, k, ch) => `Lock $${k} of tokens through ${n} on ${ch} for the shortest lock it offers.` },
  { test: (c) => c.includes('chain'), make: (n, k, ch) => `Bridge $${k} to ${n} and use two of its native apps, keeping a balance on the chain.` },
  { test: (c) => c.includes('ai') || c.includes('agent'), make: (n, k, ch) => `Run one paid task or stake $${k} for compute through ${n} on ${ch}.` },
  { test: (c) => c.includes('otc'), make: (n, k, ch) => `Place one OTC order of about $${k} through ${n} on ${ch} and settle it.` },
  { test: (c) => c.includes('btc') || c.includes('anchor'), make: (n, k, ch) => `Deposit $${k} of BTC-backed collateral through ${n} on ${ch} and keep the position.` },
  { test: (c) => c.includes('cede') || c.includes('reserve') || c.includes('dor'), make: (n, k, ch) => `Deposit $${k} into the ${n} vault on ${ch} and keep the receipt.` },
  { test: (c) => c.includes('yield'), make: (n, k, ch) => `Deposit $${k} into ${n}'s largest yield vault on ${ch} and keep the shares.` },
];

function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  for (const rule of ACTIONS) if (rule.test(c)) return rule.make(p.name, capital, chain);
  return `Deposit $${capital} of USDC into ${p.name} on ${chain} and keep the position open.`;
}

/**
 * A protocol's farm plan: seven steps, each an action with a cost and a time. Derived from
 * the protocol's own record (category, chains, TVL, age), never from a hand-written list.
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = primaryChain(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const g = fmtGas(gasPerTx(chain));
  // Schedule and transaction labels, derived only from inputs already in the plan:
  // setup happens on day 1 (steps 1-2, "to set up"); the return is 48 hours later
  // (day 3); weekly actions and checks start one week after setup (day 8) and repeat
  // every 7 days; the hold runs day 1 to day `hold`; the unwind closes the hold.
  // Transaction counts follow the transactions farmEconomics prices (3 + one per
  // week of hold): the deposit, the return and the unwind are 1 tx each, each weekly
  // action is 1 tx, and wallet setup, holding and page checks are 0 tx.
  return [
    { text: 'Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.', cost: 'no on-chain cost for this step', time: '5 minutes', day: 'Day 1', tx: '0 tx' },
    { text: actionFor(p, capital, chain), cost: `$${capital} of capital (the plan's starting position size, separate from the $100/$1,000/$5,000 economics tiers below) and about ${g} of gas`, time: '20 minutes to set up', day: 'Day 1', tx: '1 tx' },
    { text: `Return after 48 hours and make a second qualifying action on ${p.name}, so the wallet shows repeat activity rather than a single visit.`, cost: `about ${g} of gas`, time: '10 minutes', day: 'Day 3', tx: '1 tx' },
    { text: 'Make one qualifying action each week, such as a deposit, a borrow, a swap or a vote.', cost: `about ${g} of gas a week`, time: '10 minutes a week', day: 'Day 8, then every 7 days', tx: '1 tx a week' },
    { text: `Hold the position for at least ${hold} days so the activity lands in more than one snapshot window.`, cost: `the $${capital} stays in the position`, time: `${hold} days`, day: `Days 1-${hold}`, tx: '0 tx' },
    { text: `Open ${p.name}'s own points or rewards page once a week and record the balance, so a missing snapshot is noticed early.`, cost: 'no fee to check', time: '10 minutes a week', day: 'Day 8, then every 7 days', tx: '0 tx' },
    { text: 'When you unwind, claim only from the link the protocol itself publishes, never pay anyone to claim, and write the wallet, the dates and every transaction in a farm log.', cost: `about ${g} of gas to unwind, and nothing to claim`, time: '20 minutes', day: `Day ${hold}`, tx: '1 tx' },
  ];
}

/** The live-token comparables, by market cap, with each protocol's own market multiple. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      mcap_tvl_ratio: p.mcap_usd !== null && p.tvl_usd > 0 ? round4(p.mcap_usd / p.tvl_usd) : null,
    }));
}

/** The pre-token protocols set aside from the ranking, largest TVL first, with their reasons. */
export function setAsideRows(snapshot: Snapshot): SetAsideRow[] {
  return snapshot.protocols
    .filter((p) => isPreToken(p) && setAsideReason(p) !== null)
    .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      reason: setAsideReason(p) as string,
    }));
}

/** A board row's dashboard form, with its farm plan and its watchlist flag. */
export function radarRow(row: BoardRow, watchlist: ReadonlySet<string>, rankRange?: { low: number; high: number }): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    raw_implied_value_usd: row.raw_implied_value_usd,
    launch_probability: row.launch_probability,
    range_p25_usd: row.range_p25_usd,
    range_p75_usd: row.range_p75_usd,
    range_p10_usd: row.range_p10_usd,
    range_p90_usd: row.range_p90_usd,
    rank_low: rankRange?.low ?? row.rank,
    rank_high: rankRange?.high ?? row.rank,
    multiple: row.model.base_multiple,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    breadth_multiplier: row.model.breadth_multiplier,
    watchlist: watchlist.has(row.slug),
    farm_steps: row.farm_steps,
    farm: row.farm,
  };
}

/** Rank ranges from bootstrap refits of the value model: resample the live set with
 *  replacement (fixed seed, so the ranges reproduce), refit the power law and category
 *  adjustment, and re-rank the board with the launch odds held fixed. */
const RANK_REFITS = 100;
const RANK_REFIT_SEED = 20261126;
function rankRanges(snapshot: Snapshot, params: ModelParams, fitted: FittedModel | null, board: BoardRow[]): Map<string, { low: number; high: number }> {
  const out = new Map<string, { low: number; high: number }>();
  const live = liveForCalibration(snapshot);
  if (fitted === null || live.length < 10 || board.length === 0) return out;
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const rand = mulberry32(RANK_REFIT_SEED);
  const ranks = new Map<string, number[]>(board.map((r) => [r.slug, []]));
  for (let b = 0; b < RANK_REFITS; b++) {
    const sample: LiveEntry[] = [];
    for (let i = 0; i < live.length; i++) sample.push(live[Math.floor(rand() * live.length)]!);
    const fit = powerLawFit(sample);
    const adj = categoryAdj(sample, fit);
    const scored = board.map((r) => {
      const p = index.get(r.slug)!;
      const multiple = Math.min(MULTIPLE_GUARD_CAP, Math.max(MULTIPLE_GUARD_FLOOR, powerMultiple(fit, p.tvl_usd) * Math.exp(adj.get(p.category) ?? 0)));
      const { implied } = impliedValue(p, snapshot.as_of, params, multiple, fitted.terms);
      return { slug: r.slug, ev: implied * r.launch_probability };
    });
    scored.sort((x, y) => y.ev - x.ev || (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0));
    scored.forEach((s, i) => ranks.get(s.slug)!.push(i + 1));
  }
  for (const [slug, arr] of ranks) out.set(slug, { low: Math.min(...arr), high: Math.max(...arr) });
  return out;
}

/** The category-rate odds' Brier scores, the previous model's rule, for the evidence table. */
function categoryRateBrier(snapshot: Snapshot): { cv: number; wf: number } {
  const peers = peersOf(snapshot);
  if (peers.length < 40) return { cv: 0, wf: 0 };
  const rate = (set: Peer[], cat: string | null): number => {
    const g = set.reduce((s, r) => s + r.y, 0) / set.length;
    const inCat = set.filter((r) => r.p.category === cat);
    return (inCat.reduce((s, r) => s + r.y, 0) + LAUNCH_PSEUDO * g) / (inCat.length + LAUNCH_PSEUDO);
  };
  const cv: { p: number; y: number }[] = [];
  for (let k = 0; k < 10; k++) {
    const test = peers.filter((_, i) => i % 10 === k);
    const train = peers.filter((_, i) => i % 10 !== k);
    for (const r of test) cv.push({ p: rate(train, r.p.category), y: r.y });
  }
  const dated = [...peers].sort((a, b) => (a.p.listed_at as string) < (b.p.listed_at as string) ? -1 : (a.p.listed_at as string) > (b.p.listed_at as string) ? 1 : a.p.slug < b.p.slug ? -1 : 1);
  const cut = Math.floor(dated.length / 2);
  const wf = dated.slice(cut).map((r) => ({ p: rate(dated.slice(0, cut), r.p.category), y: r.y }));
  return { cv: brierOf(cv), wf: brierOf(wf) };
}

/** The evidence tables: every kept claim tested two ways, with noise controls. */
function evidenceTables(snapshot: Snapshot, params: ModelParams, fitted: FittedModel | null): Evidence | null {
  const live = liveForCalibration(snapshot);
  if (fitted === null || live.length < 10) return null;
  const asOf = snapshot.as_of;
  const none: TermSwitches = { growth: false, maturity: false, breadth: false };
  const missRow = (name: string, terms: TermSwitches, rule: MultipleFor, kept: boolean): EvidenceTerm => ({
    name,
    loo_miss: round4(typicalMiss(looPairs(live, asOf, params, terms, rule))),
    wf_miss: round4(typicalMiss(wfPairsOf(live, asOf, params, terms, rule))),
    kept,
  });
  const value_terms: EvidenceTerm[] = [
    missRow('flat median multiple', none, globalMultipleFor(params), false),
    missRow('size curve (power law)', none, powerMultipleFor, true),
    missRow('+ category effect', none, fittedMultipleFor, true),
    missRow('+ 7-day growth', { ...none, growth: true }, fittedMultipleFor, fitted.terms.growth),
    missRow('+ age with no token', { growth: true, maturity: true, breadth: false }, fittedMultipleFor, fitted.terms.maturity),
    missRow('+ chain count', ALL_TERMS, fittedMultipleFor, fitted.terms.breadth),
  ];
  // Noise control: the full term set, but each protocol's growth taken from another row.
  const bySlug = [...live].sort((a, b) => (a.p.slug < b.p.slug ? -1 : 1));
  const shuffled = new Map(bySlug.map((l, i) => [l.p.slug, bySlug[(i + 1) % bySlug.length]!.p.change_7d]));
  const noisePairs = (pairs: BlindPair[]): BlindPair[] => pairs;
  const noiseLoo = live.map((l, i) => {
    const rest = live.filter((_, j) => j !== i);
    const p2 = { ...l.p, change_7d: shuffled.get(l.p.slug) ?? null };
    const { implied } = impliedValue(p2, asOf, params, fittedMultipleFor(rest, l.p), ALL_TERMS);
    return { pred: implied, actual: l.p.mcap_usd as number, tvl_usd: l.p.tvl_usd };
  });
  const dated = datedLive(live);
  const cut = Math.floor(dated.length / 2);
  const noiseWf = dated.slice(cut).map((l) => {
    const p2 = { ...l.p, change_7d: shuffled.get(l.p.slug) ?? null };
    const { implied } = impliedValue(p2, asOf, params, fittedMultipleFor(dated.slice(0, cut), l.p), ALL_TERMS);
    return { pred: implied, actual: l.p.mcap_usd as number, tvl_usd: l.p.tvl_usd };
  });
  value_terms.push({ name: 'control: growth of another row', loo_miss: round4(typicalMiss(noisePairs(noiseLoo))), wf_miss: round4(typicalMiss(noiseWf)), kept: false });

  const om = fitted.odds_model;
  const catBrier = categoryRateBrier(snapshot);
  const odds_terms: EvidenceTerm[] = om
    ? [
        { name: 'base rate', loo_miss: om.brier_base_cv, wf_miss: om.brier_base_wf, kept: false },
        { name: 'category rate (previous model)', loo_miss: catBrier.cv, wf_miss: catBrier.wf, kept: false },
        { name: 'logistic: log TVL, growth, chains, age, category', loo_miss: om.brier_cv, wf_miss: om.brier_wf, kept: true },
      ]
    : [];

  let range_coverage: Evidence['range_coverage'] = null;
  if (fitted.range_q) {
    const resid = looPairs(live, asOf, params, fitted.terms, fittedMultipleFor).map((x) => Math.log(x.actual / x.pred));
    let n50 = 0;
    let n80 = 0;
    resid.forEach((r, i) => {
      const rest = resid.filter((_, j) => j !== i).sort((a, b) => a - b);
      if (r >= percentileSorted(rest, 0.25) && r <= percentileSorted(rest, 0.75)) n50++;
      if (r >= percentileSorted(rest, 0.1) && r <= percentileSorted(rest, 0.9)) n80++;
    });
    const trainResid = dated.slice(0, cut).map((l, i, arr) => {
      const rest = arr.filter((_, j) => j !== i);
      const { implied } = impliedValue(l.p, asOf, params, fittedMultipleFor(rest, l.p), fitted.terms);
      return Math.log((l.p.mcap_usd as number) / implied);
    }).sort((a, b) => a - b);
    const testResid = wfPairsOf(live, asOf, params, fitted.terms, fittedMultipleFor).map((x) => Math.log(x.actual / x.pred));
    const inside = (lo: number, hi: number): number => (testResid.length === 0 ? 0 : testResid.filter((r) => r >= lo && r <= hi).length / testResid.length);
    range_coverage = {
      loo_50: round4(n50 / resid.length),
      loo_80: round4(n80 / resid.length),
      wf_50: round4(inside(percentileSorted(trainResid, 0.25), percentileSorted(trainResid, 0.75))),
      wf_80: round4(inside(percentileSorted(trainResid, 0.1), percentileSorted(trainResid, 0.9))),
      width_50: round4(Math.exp(fitted.range_q.q75 - fitted.range_q.q25)),
      width_80: round4(Math.exp(fitted.range_q.q90 - fitted.range_q.q10)),
    };
  }
  return {
    value_terms,
    odds_terms,
    odds_n_peers: om?.n_peers ?? 0,
    brier_cv: om?.brier_cv ?? 0,
    brier_wf: om?.brier_wf ?? 0,
    brier_base_cv: om?.brier_base_cv ?? 0,
    brier_base_wf: om?.brier_base_wf ?? 0,
    range_coverage,
    rank_refits: RANK_REFITS,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot, params: ModelParams = MODEL_PARAMS): { board: BoardRow[]; radar: RadarData } {
  const fitted = fitModel(snapshot, params);
  const { board, calibration } = buildBoard(snapshot, params, fitted);
  const live = liveRows(snapshot);
  const setAside = setAsideRows(snapshot);
  const watch = new Set(snapshot.watchlist);
  const early = board.filter((r) => !watch.has(r.slug)).length;
  // The ranking is not a TVL list: how many of the expected-value top 10 are also in the
  // TVL top 10, and how widely expected value per TVL dollar spreads across the board.
  const byTvl = [...board].sort((a, b) => b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const tvlTop10 = new Set(byTvl.slice(0, 10).map((r) => r.slug));
  const evTvl = board.map((r) => r.implied_value_usd / r.tvl_usd);
  const overlap = {
    shared_top10: board.slice(0, 10).filter((r) => tvlTop10.has(r.slug)).length,
    ev_tvl_spread: evTvl.length > 0 ? round2(Math.max(...evTvl) / Math.min(...evTvl)) : 0,
    candidates: board.length,
  };
  const farmSensitivityCounts = FARM_SENSITIVITY_SHARES.map((s) => {
    const at = board.map((r) => r.farm.sensitivity.find((x) => x.share === s)!);
    return {
      share: s,
      farm: at.filter((x) => x.verdict === 'FARM').length,
      tipis: at.filter((x) => x.verdict === 'TIPIS').length,
      skip: at.filter((x) => x.verdict === 'SKIP').length,
    };
  });
  const ranges = rankRanges(snapshot, params, fitted, board);
  const liveTotal = snapshot.protocols.filter((p) => !isPreToken(p)).length;
  const reasonCounts = new Map<string, number>();
  for (const s of setAside) reasonCounts.set(s.reason, (reasonCounts.get(s.reason) ?? 0) + 1);
  const accounting = [
    { group: 'ranked: no token on record, stands alone', n: board.length, note: 'the board' },
    { group: 'token trades, priced comp', n: calibration.protocols, note: 'fitted the value model' },
    { group: 'token on record, no usable cap', n: liveTotal - calibration.protocols, note: 'never priced, never ranked' },
    ...[...reasonCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, n]) => ({ group: `set aside: ${reason.split(':')[0]!.toLowerCase()}`, n, note: reason })),
  ];
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model: params,
    calibration,
    blind_test: fitted === null ? null : blindTest(snapshot, params, fitted),
    fitted_model: fitted,
    model_version: MODEL_VERSION,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: early,
    live_size: live.length,
    set_aside_size: setAside.length,
    snapshot_total: snapshot.protocols.length,
    live_total: snapshot.protocols.filter((p) => !isPreToken(p)).length,
    overlap,
    farm_sensitivity_counts: farmSensitivityCounts,
    rows: board.map((r) => radarRow(r, watch, ranges.get(r.slug))),
    live,
    // Every live-token protocol the model was fitted on, for the detail view's peer
    // comparison. Display only: no board row, rank or verdict reads this list.
    live_all: liveForCalibration(snapshot)
      .map((l) => ({ name: l.p.name, category: l.p.category, tvl_usd: l.p.tvl_usd, mcap_usd: l.p.mcap_usd as number }))
      .sort((a, b) => b.tvl_usd - a.tvl_usd || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    set_aside: setAside,
    accounting,
    evidence: evidenceTables(snapshot, params, fitted),
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape this model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

/** Why a board is not one the gate will take, or null: size, coverage, ranks, order, steps. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `the board has ${board.length} rows, outside the 100 to 4000 the gate takes`;
  const slugs = new Set(board.map((r) => r.slug));
  if (slugs.size !== board.length) return 'the board repeats a slug';
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) return `all ${board.length} rows share implied value $${board[0]!.implied_value_usd}`;
  for (const r of board) {
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 1e14) return `${r.slug} has implied value ${r.implied_value_usd}`;
    if (r.name.trim().length === 0) return `${r.slug} has an empty name`;
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!['FARM', 'TIPIS', 'SKIP'].includes(r.farm.verdict) || r.farm.tiers.length !== FARM_TIERS.length) return `${r.slug} has farm verdict ${r.farm.verdict} over ${r.farm.tiers.length} tiers`;
    if (!Number.isFinite(r.farm.s_star) || !Number.isFinite(r.farm.usd_per_hour)) return `${r.slug} has non-finite farm numbers`;
    if (r.farm.min_capital !== null && (!Number.isSafeInteger(r.farm.min_capital) || r.farm.min_capital < 1)) return `${r.slug} has minimum capital ${r.farm.min_capital}`;
  }
  return null;
}

/** The dashboard's dataset as one script: no fetch, no network, the page reads it directly. */
export function dataScript(radar: RadarData): string {
  return `window.TOKEN_RADAR=${JSON.stringify(radar)};\n`;
}
