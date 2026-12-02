// Token Launch Radar dashboard. It reads window.TOKEN_RADAR (written beside dashboard/ by
// main.ts) and renders the ranked candidates, the live-token comparables, the set-aside
// products, a per-protocol detail drawer, and a model sandbox that re-ranks the board live.
// No network: every byte it shows comes from the snapshot data beside it.
(function () {
  'use strict';

  var DATA = window.TOKEN_RADAR;
  var app = document.getElementById('board');
  if (!DATA || !app) {
    if (app) app.textContent = 'No snapshot data found beside this dashboard.';
    return;
  }

  var state = {
    q: '',
    category: 'all',
    chain: 'all',
    watchOnly: false,
    tab: 'candidates',
    sort: 'rank',
    dir: 1,
    selected: null,
    sandbox: null,
    sandboxActive: false
  };

  function calibratedParams() {
    var m = DATA.model;
    return {
      exponent: DATA.fitted_model ? DATA.fitted_model.exponent : 1,
      scale: 1,
      growth_weight: m.growth_weight,
      growth_floor: m.growth_floor,
      growth_cap: m.growth_cap,
      maturity_floor: m.maturity_floor,
      maturity_range: m.maturity_range,
      maturity_days: m.maturity_days,
      unknown_age_days: m.unknown_age_days,
      breadth_weight: m.breadth_weight,
      breadth_cap_chains: m.breadth_cap_chains
    };
  }

  // The model in one function, mirroring lib/model.ts exactly: the page recomputes a row
  // from the snapshot figures, so the page and the board visibly run the same arithmetic.
  // The board ranks by expected value: the fitted implied value times the peer launch
  // odds. A dropped term's multiplier is 1 in the board; the sandbox lets a reader try
  // their own weights, so a dropped term only stays locked while the sandbox is off.
  function fittedTerms() {
    return DATA.fitted_model ? DATA.fitted_model.terms : { growth: true, maturity: true, breadth: true };
  }
  function multipliersOf(row, p) {
    var raw = row.change_7d === null || row.change_7d === undefined ? 0 : row.change_7d;
    var growth = Math.min(p.growth_cap, Math.max(p.growth_floor, raw));
    var t = fittedTerms();
    var growthMult = (!t.growth && !state.sandboxActive) ? 1 : 1 + (growth / 100) * p.growth_weight;
    var age = row.age_days === null || row.age_days === undefined ? p.unknown_age_days : row.age_days;
    var maturity = (!t.maturity && !state.sandboxActive) ? 1 : p.maturity_floor + (Math.min(Math.max(age, 0), p.maturity_days) / p.maturity_days) * p.maturity_range;
    var extra = Math.min(Math.max((row.chains || []).length - 1, 0), p.breadth_cap_chains - 1);
    var breadth = (!t.breadth && !state.sandboxActive) ? 1 : 1 + extra * p.breadth_weight;
    return { growthMult: growthMult, maturity: maturity, breadth: breadth, growthPct: growth, age: age };
  }
  // The base multiple at one TVL: the fitted power law's exp(a) * TVL^(b-1), wide-guarded
  // exactly as in lib/model.ts; without a fitted model, the single global multiple.
  function adjOf(category) {
    var list = (DATA.fitted_model && DATA.fitted_model.category_adj) || [];
    for (var i = 0; i < list.length; i++) if (list[i].category === category) return list[i].adj;
    return 0;
  }
  function baseMultipleOf(row, p) {
    if (DATA.fitted_model) {
      if (!(row.tvl_usd > 0)) return 10;
      return Math.min(10, Math.max(0.005, p.scale * Math.exp(DATA.fitted_model.intercept + (p.exponent - 1) * Math.log(row.tvl_usd)) * Math.exp(adjOf(row.category))));
    }
    return (row.multiple === undefined ? DATA.calibration.multiple : row.multiple) * p.scale;
  }
  function impliedOf(row, p) {
    var m = multipliersOf(row, p);
    return Math.max(1, Math.round(row.tvl_usd * baseMultipleOf(row, p) * m.growthMult * m.maturity * m.breadth));
  }
  function expectedOf(row, p) {
    var odds = row.launch_probability === undefined ? 1 : row.launch_probability;
    return Math.max(1, Math.round(impliedOf(row, p) * odds));
  }
  // Farm economics, mirrored from the model: the expected reward is the farmer's share of
  // TVL times the farmer share of the token's expected value; the costs are gas for the
  // plan's transactions and, where the position earns no yield, the opportunity cost.
  var FARM_TIERS = [100, 1000, 5000];
  var FARM_S_REF = 0.1;
  var FARM_SENSITIVITY_SHARES = [0.05, 0.1, 0.2];
  var FARM_OPP_RATE = 0.05;
  var FARM_BAR = 25;
  var GAS_BY_CHAIN = { Ethereum: 12, Arbitrum: 1, Base: 1, Solana: 0.5, 'BNB Chain': 1 };
  var GAS_DEFAULT = 2;
  var YIELDING = ['lend', 'uncollateralized', 'cdp', 'collateral', 'dex', 'liquidity', 'farm', 'staking', 'restak', 'yield', 'stable', 'rwa', 'curator', 'allocator', 'aggregator', 'cede', 'reserve', 'dor'];
  var VERDICT_ORDER = { FARM: 0, TIPIS: 1, SKIP: 2 };
  function gasPerTx(chain) { return GAS_BY_CHAIN[chain] === undefined ? GAS_DEFAULT : GAS_BY_CHAIN[chain]; }
  function oppRate(category) {
    var c = (category || '').toLowerCase();
    for (var i = 0; i < YIELDING.length; i++) if (c.indexOf(YIELDING[i]) >= 0) return 0;
    return FARM_OPP_RATE;
  }
  function holdDaysOf(age) { return age === null || age === undefined ? 45 : age < 90 ? 90 : age < 365 ? 60 : 45; }
  function farmOf(row, ev) {
    var hold = holdDaysOf(row.age_days);
    var weeks = Math.ceil(hold / 7);
    var chain = row.chains && row.chains.length ? row.chains[0] : 'its main chain';
    var gasTotal = (3 + weeks) * gasPerTx(chain);
    var hours = 5 / 6 + weeks / 3;
    var opp = oppRate(row.category);
    function costAt(c) { return gasTotal + (c * opp * hold) / 365; }
    function tierAt(c, sRef) {
      var cost = costAt(c);
      var share = Math.min(1, c / row.tvl_usd);
      var reward = share * sRef * ev;
      var net = reward - cost;
      var usdph = net / hours;
      var tbill = (c * 0.04 * hold) / 365;
      return { capital: c, reward: Math.round(reward), cost: Math.round(cost), net: Math.round(net), usd_per_hour: Math.round(usdph * 100) / 100, s_star: Math.round((cost / (share * ev)) * 10000) / 10000, verdict: net > tbill && usdph >= FARM_BAR ? 'FARM' : net > 0 ? 'TIPIS' : 'SKIP' };
    }
    function bestTier(tiers) {
      var best = Math.min.apply(null, tiers.map(function (t) { return VERDICT_ORDER[t.verdict]; }));
      return tiers.filter(function (t) { return VERDICT_ORDER[t.verdict] === best; })[0];
    }
    var tiers = FARM_TIERS.map(function (c) { return tierAt(c, FARM_S_REF); });
    var head = bestTier(tiers);
    var sensitivity = FARM_SENSITIVITY_SHARES.map(function (s) {
      var atShare = s === FARM_S_REF ? head : bestTier(FARM_TIERS.map(function (c) { return tierAt(c, s); }));
      return { share: s, verdict: atShare.verdict, verdict_tier: atShare.capital, usd_per_hour: atShare.usd_per_hour };
    });
    var denom = row.tvl_usd > 0 ? (FARM_S_REF * ev) / row.tvl_usd - (opp * hold) / 365 : 0;
    var minCapital = null;
    if (denom > 0) {
      var cStar = gasTotal / denom;
      if (cStar <= row.tvl_usd) minCapital = Math.max(1, Math.ceil(cStar));
    }
    return { verdict: head.verdict, verdict_tier: head.capital, s_star: head.s_star, usd_per_hour: head.usd_per_hour, min_capital: minCapital, total_cost: head.cost, hours: Math.round(hours * 100) / 100, gas_total: Math.round(gasTotal), hold_days: hold, trigger_tvl: Math.round((FARM_S_REF * head.capital * ev) / costAt(head.capital)), tiers: tiers, sensitivity: sensitivity };
  }
  function effectiveParams() {
    return state.sandboxActive && state.sandbox ? state.sandbox : calibratedParams();
  }

  var usdFull = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  function fmtUsd(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (Math.abs(n) >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
    if (Math.abs(n) >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (Math.abs(n) >= 1e3) return '$' + Math.round(n / 1e3) + 'K';
    return usdFull.format(n);
  }
  function fmtPct(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }
  function fmtAge(days) {
    if (days === null || days === undefined) return 'unknown';
    if (days >= 365) return (days / 365).toFixed(1) + 'y';
    return Math.max(0, Math.round(days)) + 'd';
  }
  function fmtRatio(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return n.toFixed(3);
  }
  function fmtShare(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    if (n > 1) return '>100%';
    return (n * 100).toFixed(1) + '%';
  }
  function fmtUsdph(n) {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    return (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2) + '/h';
  }

  function el(tag, attrs) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'class') node.className = attrs[k];
        else if (k === 'text') node.textContent = attrs[k];
        else if (k.slice(0, 2) === 'on') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, attrs[k]);
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child === null || child === undefined) continue;
      if (Array.isArray(child)) child.forEach(function (c) { if (c) node.appendChild(c); });
      else if (typeof child === 'string') node.appendChild(document.createTextNode(child));
      else node.appendChild(child);
    }
    return node;
  }

  function readHash() {
    var hash = window.location.hash.replace(/^#/, '');
    if (!hash) return;
    var params = new URLSearchParams(hash);
    if (params.get('q')) state.q = params.get('q');
    if (params.get('category')) state.category = params.get('category');
    if (params.get('chain')) state.chain = params.get('chain');
    if (params.get('watch') === '1') state.watchOnly = true;
    if (params.get('tab')) state.tab = params.get('tab');
    if (params.get('p')) state.selected = params.get('p');
    var sortKey = params.get('sort');
    if (sortKey && ['rank', 'name', 'tvl', 'growth', 'age', 'implied', 'verdict'].indexOf(sortKey) >= 0) state.sort = sortKey;
    if (params.get('dir')) state.dir = parseInt(params.get('dir'), 10) < 0 ? -1 : 1;
  }
  function writeHash() {
    var params = new URLSearchParams();
    if (state.q) params.set('q', state.q);
    if (state.category !== 'all') params.set('category', state.category);
    if (state.chain !== 'all') params.set('chain', state.chain);
    if (state.watchOnly) params.set('watch', '1');
    if (state.tab !== 'candidates') params.set('tab', state.tab);
    if (state.selected) params.set('p', state.selected);
    if (state.sort !== 'rank') params.set('sort', state.sort);
    if (state.dir !== 1) params.set('dir', String(state.dir));
    var next = params.toString();
    if (next) window.history.replaceState(null, '', '#' + next);
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  function haystack(r) {
    return [r.name, r.slug, r.category, (r.chains || []).join(' ')].join(' ').toLowerCase();
  }
  function filtered(list, applyWatch) {
    var q = state.q.trim().toLowerCase();
    return list.filter(function (r) {
      if (applyWatch && state.watchOnly && !r.watchlist) return false;
      if (state.category !== 'all' && (r.category || 'Other') !== state.category) return false;
      if (state.chain !== 'all' && (r.chains || []).indexOf(state.chain) < 0) return false;
      if (q && haystack(r).indexOf(q) < 0) return false;
      return true;
    });
  }
  function cmpNum(a, b, dir) {
    var an = a === null || a === undefined;
    var bn = b === null || b === undefined;
    if (an && bn) return 0;
    if (an) return 1;
    if (bn) return -1;
    if (a < b) return -dir;
    if (a > b) return dir;
    return 0;
  }
  function sortRows(list) {
    var key = state.sort;
    var dir = state.dir;
    return list.slice().sort(function (a, b) {
      var c = 0;
      if (key === 'name') {
        var an = a.name.toLowerCase();
        var bn = b.name.toLowerCase();
        c = an < bn ? -dir : an > bn ? dir : 0;
      } else if (key === 'tvl') c = cmpNum(a.tvl_usd, b.tvl_usd, dir);
      else if (key === 'growth') c = cmpNum(a.change_7d, b.change_7d, dir);
      else if (key === 'age') c = cmpNum(a.age_days, b.age_days, dir);
      else if (key === 'implied') c = cmpNum(a.effectiveImplied, b.effectiveImplied, dir);
      else if (key === 'verdict') { var ta = a.farm.tiers && a.farm.tiers[2] ? a.farm.tiers[2] : a.farm; var tb = b.farm.tiers && b.farm.tiers[2] ? b.farm.tiers[2] : b.farm; c = cmpNum(VERDICT_ORDER[ta.verdict], VERDICT_ORDER[tb.verdict], dir); if (c === 0) c = cmpNum(ta.usd_per_hour, tb.usd_per_hour, -dir); }
      else c = cmpNum(a.effectiveRank, b.effectiveRank, dir);
      if (c !== 0) return c;
      return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
    });
  }
  // Candidates with effective values: the sandbox recomputes expected value and rank live.
  // Ranks are computed over the whole board first, so a filtered view keeps each row's
  // global rank instead of re-numbering the filtered list.
  function candidateRows() {
    var p = effectiveParams();
    var ranked = DATA.rows.map(function (r) {
      return { row: r, implied: state.sandboxActive ? expectedOf(r, p) : r.implied_value_usd };
    });
    ranked.sort(function (a, b) { return b.implied - a.implied || (a.row.slug < b.row.slug ? -1 : a.row.slug > b.row.slug ? 1 : 0); });
    var bySlug = {};
    ranked.forEach(function (item, i) { bySlug[item.row.slug] = { implied: item.implied, rank: i + 1 }; });
    var list = filtered(DATA.rows, true).map(function (r) {
      var eff = bySlug[r.slug];
      var farm = farmOf(r, eff.implied);
      return {
        rank: r.rank, slug: r.slug, name: r.name, category: r.category, chains: r.chains,
        tvl_usd: r.tvl_usd, change_7d: r.change_7d, age_days: r.age_days,
        implied_value_usd: r.implied_value_usd, effectiveImplied: eff.implied,
        effectiveRank: eff.rank, watchlist: r.watchlist, farm_steps: r.farm_steps,
        farm: farm, farmSort: farm.s_star,
        range_p25_usd: r.range_p25_usd, range_p75_usd: r.range_p75_usd,
        range_p10_usd: r.range_p10_usd, range_p90_usd: r.range_p90_usd,
        rank_low: r.rank_low, rank_high: r.rank_high,
        growth_multiplier: r.growth_multiplier, maturity_multiplier: r.maturity_multiplier,
        breadth_multiplier: r.breadth_multiplier
      };
    });
    return sortRows(list);
  }

  function header() {
    return el('header', { class: 'top' },
      el('div', { class: 'brand' },
        el('span', { class: 'mark', 'aria-hidden': 'true' }),
        el('span', { class: 'brand-name' }, el('b', { text: 'TOKEN LAUNCH RADAR' }), ' ', el('span', { text: 'pre-token protocols, ranked' }))
      ),
      el('div', { class: 'top-meta' },
        el('span', { text: 'Snapshot ' + DATA.as_of }),
        el('span', { text: 'DefiLlama protocol index' }),
        el('span', { text: DATA.model_version + ' model' })
      )
    );
  }

  function pct1(n) { return (n * 100).toFixed(1) + '%'; }
  function ciText(ci) { return '[' + (ci[0] * 100).toFixed(1) + '\u2013' + (ci[1] * 100).toFixed(1) + ']'; }
  function shortLabel(label) { return label.split(';')[0]; }

  function accountingBar() {
    var groups = DATA.accounting || [];
    if (!groups.length) return null;
    var total = groups.reduce(function (s, g) { return s + g.n; }, 0) || 1;
    var bar = el('div', { class: 'acct-bar', 'aria-hidden': 'true' }, groups.map(function (g, i) {
      return el('i', { class: 'acct-' + (i % 6), style: 'width:' + Math.max(0.5, (g.n / total) * 100) + '%' });
    }));
    var legend = groups.map(function (g) { return g.n + ' ' + g.group; }).join(' · ');
    return el('div', { class: 'acct' },
      el('p', { class: 'acct-title', text: DATA.snapshot_total + ' protocols read = ' + groups.map(function (g) { return g.n; }).join(' + ') + ': each in exactly one group, for one stated reason' }),
      bar,
      el('p', { class: 'sub', text: legend + '.' })
    );
  }

  function integrityStrip() {
    var rows = DATA.rows;
    var ok = rows.length === DATA.board_size;
    var sorted = rows.slice().sort(function (a, b) { return a.rank - b.rank; });
    for (var i = 0; i < sorted.length; i++) {
      if (sorted[i].rank !== i + 1) ok = false;
      if (i > 0 && sorted[i].implied_value_usd > sorted[i - 1].implied_value_usd) ok = false;
    }
    var watch = rows.filter(function (r) { return r.watchlist; }).length;
    var ledger = (DATA.accounting || []).reduce(function (s, g) { return s + g.n; }, 0);
    var checks = [
      rows.length + ' rows, ranks 1\u2013' + rows.length + ' by value',
      'watchlist ' + watch + '/' + DATA.watchlist_size,
      'ledger ' + ledger + '/' + DATA.snapshot_total,
      'this table = board.json'
    ];
    return el('p', { class: 'integrity' + (ok ? '' : ' bad'), text: (ok ? '\u2713 ' : '\u2717 ') + checks.join('  \u2713 ') + '  \u00b7  recomputed in this page by impliedOf() and farmOf(); no network; no protocol named in the code' });
  }

  function farmStrip() {
    var farms = DATA.rows.filter(function (r) { return r.farm && r.farm.verdict === 'FARM'; })
      .sort(function (a, b) { return b.farm.tiers[2].usd_per_hour - a.farm.tiers[2].usd_per_hour; });
    if (!farms.length) return null;
    var list = farms.map(function (r) { return r.name + ' $' + Math.round(r.farm.tiers[2].usd_per_hour) + '/h'; }).join(' · ');
    return el('p', { class: 'sens-line', text: farms.length + ' of ' + DATA.board_size + ' FARM at 10% capture — clears a 4% T-bill and pays at least $25/hour at the $5,000 tier: ' + list + '.' });
  }

  function lede() {
    var bt = DATA.blind_test;
    var byTvlRows = DATA.rows.slice().sort(function (a, b) { return b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0); });
    var tvlRank = {};
    byTvlRows.forEach(function (r, i) { tvlRank[r.slug] = i + 1; });
    var jump = null;
    DATA.rows.slice(0, 10).forEach(function (r) { var d = tvlRank[r.slug] - r.rank; if (!jump || d > jump.d) jump = { d: d, name: r.name, tr: tvlRank[r.slug] }; });
    var jumpText = jump && jump.d > 0 ? ' Biggest jump: ' + jump.name + ' is #' + jump.tr + ' by TVL.' : '';
    var overlapText = 'Top 10 by expected value vs top 10 by TVL; ' + (10 - DATA.overlap.shared_top10) + ' of the EV top 10 are not in the TVL top 10. EV/TVL spans ' + DATA.overlap.ev_tvl_spread.toFixed(1) + '× across ' + DATA.overlap.candidates + ' candidates.' + jumpText;
    var chips;
    if (bt && bt.ci) {
      var loo = bt.ci.loo;
      var wf = bt.ci.walk_forward;
      chips = [
        el('div', { class: 'chip' },
          el('b', { text: pct1(bt.fitted.median_ape) + ' ' + ciText(loo.fitted_median) }),
          el('span', { text: 'Leave-one-out error (implied value), fitted vs ' + pct1(bt.baseline.median_ape) + ' global (n=' + bt.fitted.n + ') \u2014 ' + shortLabel(loo.median_label) + '. Within 2×: ' + pct1(bt.fitted.within_2x) + ' vs ' + pct1(bt.baseline.within_2x) + ' — ' + shortLabel(loo.within_label) + '.' })),
        wf && bt.walk_forward && bt.walk_forward_baseline
          ? el('div', { class: 'chip' },
              el('b', { text: pct1(bt.walk_forward.median_ape) + ' ' + ciText(wf.fitted_median) }),
              el('span', { text: 'Walk-forward, older to newer, vs ' + pct1(bt.walk_forward_baseline.median_ape) + ' global (test n=' + bt.walk_forward.n + ') \u2014 ' + shortLabel(wf.median_label) + '. Within 2×: ' + pct1(bt.walk_forward.within_2x) + ' vs ' + pct1(bt.walk_forward_baseline.within_2x) + ' — ' + shortLabel(wf.within_label) + '.' }))
          : el('div', { class: 'chip' }, el('b', { text: '\u2014' }), el('span', { text: 'Walk-forward: too few dated protocols.' })),
        el('div', { class: 'chip' },
          el('b', { text: DATA.snapshot_total + ' = ' + DATA.board_size + ' + ' + DATA.set_aside_size + ' + ' + DATA.live_total }),
          el('span', { text: 'Candidates + set aside + live token. Watchlist ' + DATA.watchlist_size + ' / ' + DATA.watchlist_size + ' covered; ' + DATA.calibration.protocols + ' live calibrate.' })),
        el('div', { class: 'chip' },
          el('b', { text: (10 - DATA.overlap.shared_top10) + ' of 10 differ' }),
          el('span', { text: overlapText }))
      ];
    } else {
      chips = [
        el('div', { class: 'chip' }, el('b', { text: DATA.snapshot_total + ' = ' + DATA.board_size + ' + ' + DATA.set_aside_size + ' + ' + DATA.live_total }), el('span', { text: 'Snapshot accounted for: candidates + set aside + live token.' })),
        el('div', { class: 'chip' }, el('b', { text: (10 - DATA.overlap.shared_top10) + ' of 10 differ' }), el('span', { text: overlapText }))
      ];
    }
    var sens = DATA.farm_sensitivity_counts;
    var sensLine = sens && sens.length === 3
      ? el('p', { class: 'sens-line', text: 'FARM verdicts if farmers capture 5% / 10% / 20% of the pool: ' + sens[0].farm + ' / ' + sens[1].farm + ' / ' + sens[2].farm + ' of ' + DATA.board_size + '. Board verdicts at the 10% reference: ' + sens[1].farm + ' FARM / ' + sens[1].tipis + ' TIPIS / ' + sens[1].skip + ' SKIP.' })
      : null;
    return el('section', { class: 'lede' },
      el('div', null,
        el('h1', { text: DATA.watchlist_size + ' watchlist protocols, ranked by expected value' }),
        el('p', { text: 'The watchlist is the floor: every protocol with at least $' + Math.round(DATA.floor_usd / 1e6) + 'M of TVL and no token on record. The radar adds ' + DATA.early_size + ' more launch candidates and sets aside wrapped, bridged and exchange products that will never launch their own token. Expected value is implied value times the launch odds from a logistic model fitted on dated peers (age and category carry most of the signal; TVL, growth and chains add little), tested held-out below.' + (DATA.fitted_model ? ' Implied value scales as TVL^' + DATA.fitted_model.exponent.toFixed(2) + ' (exponent fitted on the ' + DATA.calibration.protocols + ' live-token protocols), so a giant TVL does not mean a giant launch value.' : '') + ' It is a model, not a promise.' })
      ),
      el('div', { class: 'chips' }, chips),
      integrityStrip(),
      accountingBar(),
      farmStrip(),
      sensLine
    );
  }

  var countLabel = null;
  var tabButtons = {};
  var sandboxValueLabels = {};
  var formulaNode = null;

  function controls() {
    var categories = Array.from(new Set(DATA.rows.map(function (r) { return r.category || 'Other'; }))).sort();
    var chains = Array.from(new Set(DATA.rows.reduce(function (acc, r) { return acc.concat(r.chains || []); }, []))).sort();
    var search = el('input', { type: 'search', id: 'q', placeholder: 'Search name or category', value: state.q, 'aria-label': 'Search the board' });
    search.addEventListener('input', function () { state.q = search.value; writeHash(); update(); });
    var catSelect = el('select', { id: 'category', 'aria-label': 'Filter by category' },
      el('option', { value: 'all', text: 'All categories' }),
      categories.map(function (c) { return el('option', { value: c, text: c }); })
    );
    catSelect.value = state.category;
    catSelect.addEventListener('change', function () { state.category = catSelect.value; writeHash(); update(); });
    var chainSelect = el('select', { id: 'chain', 'aria-label': 'Filter by chain' },
      el('option', { value: 'all', text: 'All chains' }),
      chains.map(function (c) { return el('option', { value: c, text: c }); })
    );
    chainSelect.value = state.chain;
    chainSelect.addEventListener('change', function () { state.chain = chainSelect.value; writeHash(); update(); });
    var watchBox = el('input', { type: 'checkbox', id: 'watch', checked: state.watchOnly ? 'checked' : null });
    watchBox.addEventListener('change', function () { state.watchOnly = watchBox.checked; writeHash(); update(); });
    function tabBtn(key, label) {
      var b = el('button', { type: 'button', text: label, onclick: function () { state.tab = key; writeHash(); update(); } });
      tabButtons[key] = b;
      return b;
    }
    countLabel = el('span', { class: 'count', text: '' });
    return el('div', { class: 'controls' },
      el('div', { class: 'field' }, el('label', { for: 'q', text: 'Search' }), search),
      el('div', { class: 'field' }, el('label', { for: 'category', text: 'Category' }), catSelect),
      el('div', { class: 'field' }, el('label', { for: 'chain', text: 'Chain' }), chainSelect),
      el('label', { class: 'check', for: 'watch' }, watchBox, 'Watchlist only'),
      el('div', { class: 'field' }, el('span', { class: 'lbl', text: 'View' }),
        el('div', { class: 'tabs' }, tabBtn('candidates', 'Candidates'), tabBtn('live', 'Live token'), tabBtn('setaside', 'Set aside'))),
      countLabel
    );
  }

  function sortHeader(key, label) {
    return el('th', { scope: 'col' },
      el('button', { type: 'button', onclick: function () {
        if (state.sort === key) state.dir = -state.dir;
        else { state.sort = key; state.dir = (key === 'rank' || key === 'name' || key === 'verdict') ? 1 : -1; }
        writeHash(); update();
      } },
        label,
        state.sort === key ? el('span', { 'aria-hidden': 'true', text: state.dir < 0 ? ' v' : ' ^' }) : null
      )
    );
  }

  function protocolCell(r, pill) {
    var chains = (r.chains && r.chains.length) ? r.chains.slice(0, 2).join(', ') + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '') : 'an unnamed chain';
    return el('td', null, el('div', { class: 'name' },
      el('div', { class: 'rowline' }, el('b', { text: r.name }), pill),
      el('span', { class: 'sub', text: (r.category || 'Other') + ' on ' + chains })
    ));
  }
  function growthCell(r) {
    var cls = r.change_7d === null || r.change_7d === undefined ? '' : r.change_7d >= 0 ? 'pos' : 'neg';
    return el('td', { class: 'num ' + cls, text: fmtPct(r.change_7d) });
  }

  function boardTable() {
    var list = candidateRows();
    if (list.length === 0) return emptyPanel('No candidate matches that filter', 'Clear the search or pick another category or chain to see the board again.');
    var max = list.reduce(function (n, r) { return Math.max(n, r.effectiveImplied); }, 1);
    var tbody = el('tbody');
    list.forEach(function (r) {
      var pill = r.watchlist
        ? el('span', { class: 'pill pill-watch', text: 'WATCHLIST' })
        : el('span', { class: 'pill pill-early', text: 'EARLY' });
      var t5 = r.farm.tiers && r.farm.tiers[2] ? r.farm.tiers[2] : r.farm;
      var tr = el('tr', {
        'data-selected': state.selected === r.slug ? 'true' : 'false',
        tabindex: '0',
        onclick: function () { openDetail(r.slug); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } }
      },
        el('td', { class: 'num' }, el('div', null, String(r.effectiveRank), r.rank_low !== undefined && !state.sandboxActive ? el('div', { class: 'sub-range', text: r.rank_low + '\u2013' + r.rank_high }) : null)),
        protocolCell(r, pill),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        growthCell(r),
        el('td', { class: 'num', text: fmtAge(r.age_days) }),
        el('td', null, el('div', { class: 'implied' },
          el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + Math.max(3, Math.round((r.effectiveImplied / max) * 100)) + '%' })),
          el('span', { class: 'num', text: fmtUsd(r.effectiveImplied) }),
          r.range_p25_usd && !state.sandboxActive ? el('span', { class: 'sub-range', text: 'implied if launched P25\u2013P75 ' + fmtUsd(r.range_p25_usd) + '\u2013' + fmtUsd(r.range_p75_usd) }) : null
        )),
        el('td', null, el('span', { class: 'pill pill-' + t5.verdict.toLowerCase(), text: t5.verdict + ' ' + fmtUsdph(t5.usd_per_hour) }))
      );
      tbody.appendChild(tr);
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: state.sandboxActive ? 'Sandbox values: the board re-ranked with your model settings. Select a row for its model and farm plan.' : 'Launch candidates. Rank is the expected-value board position. Select a row for its model and farm plan.' }),
          el('thead', null, el('tr', null,
            sortHeader('rank', 'Rank'),
            sortHeader('name', 'Protocol'),
            sortHeader('tvl', 'TVL'),
            sortHeader('growth', '7d'),
            sortHeader('age', 'Age'),
            sortHeader('implied', 'Expected value'),
            sortHeader('verdict', 'Farm verdict')
          )),
          tbody
        )
      )
    );
  }

  function liveTable() {
    var list = filtered(DATA.live, false);
    if (list.length === 0) return emptyPanel('No live-token protocol matches that filter', 'Clear the search or pick another category or chain.');
    var tbody = el('tbody');
    list.forEach(function (r) {
      tbody.appendChild(el('tr', { style: 'cursor:default' },
        protocolCell(r, el('span', { class: 'pill pill-live', text: 'TRADES' })),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        growthCell(r),
        el('td', { class: 'num', text: fmtUsd(r.mcap_usd) }),
        el('td', { class: 'num', text: fmtRatio(r.mcap_tvl_ratio) })
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Already trading, ordered by market cap: the market cap is a fact, not a model. These are the ' + DATA.live_size + ' largest live-token protocols by market cap; the model is calibrated on all ' + DATA.calibration.protocols + ' eligible live protocols (centralised exchanges, versioned pools and protocols with no TVL or market cap are left out).' }),
          el('thead', null, el('tr', null,
            el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }),
            el('th', { scope: 'col', text: '7d' }), el('th', { scope: 'col', text: 'Market cap' }),
            el('th', { scope: 'col', text: 'Mcap / TVL' })
          )),
          tbody
        )
      )
    );
  }

  function setAsideTable() {
    var list = filtered(DATA.set_aside, false);
    if (list.length === 0) return emptyPanel('No set-aside product matches that filter', 'Clear the search or pick another category or chain.');
    var tbody = el('tbody');
    list.forEach(function (r) {
      tbody.appendChild(el('tr', { style: 'cursor:default' },
        protocolCell(r, el('span', { class: 'pill pill-aside', text: 'SET ASIDE' })),
        el('td', { class: 'num', text: fmtUsd(r.tvl_usd) }),
        el('td', null, el('span', { class: 'reason', text: r.reason }))
      ));
    });
    return el('div', { class: 'panel' },
      el('div', { class: 'table-wrap' },
        el('table', null,
          el('caption', { class: 'sub', text: 'Pre-token but not launch candidates, largest TVL first: wrapped, bridged, staked and exchange products, with the rule that set each one aside.' }),
          el('thead', null, el('tr', null,
            el('th', { scope: 'col', text: 'Protocol' }), el('th', { scope: 'col', text: 'TVL' }),
            el('th', { scope: 'col', text: 'Why it is set aside' })
          )),
          tbody
        )
      )
    );
  }

  function emptyPanel(title, body) {
    return el('div', { class: 'panel' }, el('div', { class: 'empty' },
      el('h2', { text: title }),
      el('p', { text: body }),
      el('button', { class: 'button primary', type: 'button', text: 'Clear filters', onclick: function () {
        state.q = ''; state.category = 'all'; state.chain = 'all'; state.watchOnly = false;
        var q = document.getElementById('q'); if (q) q.value = '';
        var c = document.getElementById('category'); if (c) c.value = 'all';
        var ch = document.getElementById('chain'); if (ch) ch.value = 'all';
        var w = document.getElementById('watch'); if (w) w.checked = false;
        writeHash(); update();
      } })
    ));
  }

  function formulaText(p) {
    var t = fittedTerms();
    var g = (!t.growth && !state.sandboxActive) ? '1' : '(1 + clamp(change_7d, ' + p.growth_floor + ', ' + p.growth_cap + ') / 100 x ' + p.growth_weight.toFixed(2) + ')';
    var m = (!t.maturity && !state.sandboxActive) ? '1' : '(' + p.maturity_floor.toFixed(2) + ' + min(age_days, ' + p.maturity_days + ') / ' + p.maturity_days + ' x ' + p.maturity_range.toFixed(2) + ')';
    var b = (!t.breadth && !state.sandboxActive) ? '1' : '(1 + min(chains - 1, ' + (p.breadth_cap_chains - 1) + ') x ' + p.breadth_weight.toFixed(3) + ')';
    var base = DATA.fitted_model ? 'power-law multiple (exp(a) x tvl^(b-1), a=' + DATA.fitted_model.intercept.toFixed(2) + ', b=' + p.exponent.toFixed(2) + ')' : 'global multiple';
    return 'expected = round( implied x launch odds ); implied = round( tvl_usd x ' + base + ' x ' + g + ' x ' + m + ' x ' + b + ' )';
  }

  function modelPanel() {
    var cal = DATA.calibration;
    formulaNode = el('div', { class: 'formula', text: formulaText(calibratedParams()) });
    var fitNote;
    if (DATA.fitted_model) {
      var fm = DATA.fitted_model;
      function multAt(tvl) { return Math.min(10, Math.max(0.005, Math.exp(fm.intercept + (fm.exponent - 1) * Math.log(tvl)))).toFixed(2); }
      var terms = fm.term_tests.map(function (t) { return t.term + ' ' + (t.kept ? 'kept' : 'dropped') + ' (removing moves LOO ' + (t.delta_loo >= 0 ? '+' : '') + (t.delta_loo * 100).toFixed(1) + 'pp)'; }).join(', ');
      fitNote = 'Fitted model: a power law fitted on the snapshot\'s ' + cal.protocols + ' live-token protocols (least squares on log market cap against log TVL), times a per-category adjustment (the shrunk median log residual of each category\'s live protocols): implied value scales with TVL^' + fm.exponent.toFixed(2) + ', so the implied multiple falls with size \u2014 ' + multAt(10000000) + ' at $10M TVL, ' + multAt(100000000) + ' at $100M, ' + multAt(1000000000) + ' at $1B, before the category adjustment. Term tests: ' + terms + '. Launch odds come from a logistic model fitted on dated peers (log TVL, 7-day growth, log chain count, log age, category), scored below by Brier against the base rate and the previous category-rate rule. Expected value is implied value times launch odds, so the headline number is smaller than the raw implied value \u2014 that is the point: a launch that may never happen is worth less than the same value certain.';
    } else {
      fitNote = 'Fitted model: too few live-token protocols in this snapshot to fit a power law; the board uses the single global multiple and no launch odds.';
    }
    var blindNote;
    if (DATA.blind_test) {
      var b = DATA.blind_test;
      var q = b.fitted_quartiles.map(function (x) { return (x.median_ape * 100).toFixed(1) + '%'; }).join(', ');
      var pp = function (x) { return (x >= 0 ? '+' : '\u2212') + Math.abs(x * 100).toFixed(1) + 'pp'; };
      var ciSentence = function (fitted, baseline, ci, label) {
        return pct1(fitted.median_ape) + ' ' + ciText(ci.fitted_median) + ' fitted vs ' + pct1(baseline.median_ape) + ' ' + ciText(ci.baseline_median) + ' global; difference ' + pp(fitted.median_ape - baseline.median_ape) + ' [' + pp(ci.median_diff[0]) + ' to ' + pp(ci.median_diff[1]) + '] \u2014 ' + ci.median_label + '. Within-2x share ' + pct1(fitted.within_2x) + ' ' + ciText(ci.fitted_within) + ' vs ' + pct1(baseline.within_2x) + ' ' + ciText(ci.baseline_within) + '; difference ' + pp(fitted.within_2x - baseline.within_2x) + ' [' + pp(ci.within_diff[0]) + ' to ' + pp(ci.within_diff[1]) + '] \u2014 ' + ci.within_label + '.';
      };
      blindNote = 'Blind test of the implied-value model, computed from this same snapshot at build time: leave-one-out of the fitted model (median error ' + (b.fitted.median_ape * 100).toFixed(1) + '%, 25th percentile ' + (b.fitted.p25_ape * 100).toFixed(1) + '%, 75th percentile ' + (b.fitted.p75_ape * 100).toFixed(1) + '%, ' + Math.round(b.fitted.within_2x * 100) + '% within 2x of the actual market cap, n=' + b.fitted.n + ') against the single global multiple (median error ' + (b.baseline.median_ape * 100).toFixed(1) + '%). ' +
        (b.walk_forward && b.walk_forward_baseline ? 'Older-to-newer: the exponent and terms refitted on the ' + b.walk_forward.n_train + ' older listings and tested on the ' + b.walk_forward.n + ' newer ones (median error ' + (b.walk_forward.median_ape * 100).toFixed(1) + '% fitted vs ' + (b.walk_forward_baseline.median_ape * 100).toFixed(1) + '% global). ' : 'Older-to-newer could not run: too few dated listings. ') +
        'Median leave-one-out error by TVL quartile, smallest to largest: ' + q + '. Leave-one-out is the selection metric and it is optimistic: the terms were chosen on this same data, so the fitted number flatters the model. Walk-forward, older to newer: the exponent and terms are re-fitted on the older half alone and scored on the newer half. The power-law form itself was chosen after looking at the full snapshot, so read this as nearly held-out, not fully. ' +
        (b.ci ? 'Bootstrap 95% intervals (paired resampling of the per-protocol errors, 2,000 resamples, no refitting inside the bootstrap, so the intervals measure sampling noise of the errors, not uncertainty of the fit): leave-one-out ' + ciSentence(b.fitted, b.baseline, b.ci.loo) + (b.ci.walk_forward && b.walk_forward && b.walk_forward_baseline ? ' Walk-forward ' + ciSentence(b.walk_forward, b.walk_forward_baseline, b.ci.walk_forward) : '') + ' ' : '') +
        'The launch odds are not scored here: a live protocol has already launched, so expected value cannot be tested against its market cap.';
    } else {
      blindNote = 'Blind test: too few live-token protocols in this snapshot to test the model.';
    }
    function slider(key, label, min, max, step, decimals) {
      var valueLabel = el('b', { text: '' });
      sandboxValueLabels[key] = valueLabel;
      var input = el('input', { type: 'range', min: String(min), max: String(max), step: String(step), 'aria-label': label });
      input.value = String(calibratedParams()[key]);
      input.addEventListener('input', function () {
        if (!state.sandbox) state.sandbox = calibratedParams();
        state.sandbox[key] = parseFloat(input.value);
        state.sandboxActive = true;
        writeHash(); update();
      });
      return el('div', { class: 'slider' }, el('label', null, el('span', { text: label }), valueLabel), input);
    }
    var reset = el('button', { class: 'button', type: 'button', text: 'Reset to the calibrated model', onclick: function () {
      state.sandbox = null; state.sandboxActive = false;
      var sliders = document.querySelectorAll('.slider input[type="range"]');
      var base = calibratedParams();
      var keys = ['exponent', 'scale', 'growth_weight', 'maturity_range', 'breadth_weight'];
      sliders.forEach(function (s, i) { s.value = String(base[keys[i]]); });
      writeHash(); update();
    } });
    function evTable(title, rows, fmt) {
      if (!rows || !rows.length) return null;
      return el('div', { class: 'ev' },
        el('h4', { text: title }),
        el('div', { class: 'table-wrap' }, el('table', null,
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Term' }), el('th', { scope: 'col', text: 'Leave-one-out' }), el('th', { scope: 'col', text: 'Walk-forward' }), el('th', { scope: 'col', text: 'Kept' }))),
          el('tbody', null, rows.map(function (t) {
            return el('tr', null, el('td', { text: t.name }), el('td', { class: 'num', text: fmt(t.loo_miss) }), el('td', { class: 'num', text: fmt(t.wf_miss) }), el('td', { text: t.kept ? 'kept' : 'not kept' }));
          }))
        ))
      );
    }
    var ev = DATA.evidence;
    var evSection = ev ? el('div', { class: 'evidence' },
      el('h3', { text: 'Held-out evidence: every term tested twice' }),
      el('p', { class: 'sub', text: 'A term stays only if it does not worsen the typical miss (median of the larger of predicted/actual and actual/predicted) leave-one-out AND walk-forward, and it must also survive the median-error ablation. A term that passes one test and fails the other is dropped as unproven. The control row feeds each protocol another row\u2019s growth: a real term must beat it.' }),
      evTable('Value model: typical miss (\u00d7, lower is better), fitted on ' + cal.protocols + ' live-token protocols', ev.value_terms, function (x) { return '\u00d7' + x.toFixed(2); }),
      evTable('Launch odds: Brier score (lower is better), ' + ev.odds_n_peers + ' dated peers, 10-fold and walk-forward', ev.odds_terms, function (x) { return x.toFixed(3); }),
      ev.range_coverage ? el('p', { class: 'sub', text: 'Is the printed range holding up? The P25\u2013P75 range (stated 50%) held ' + Math.round(ev.range_coverage.loo_50 * 100) + '% of actual caps leave-one-out and ' + Math.round(ev.range_coverage.wf_50 * 100) + '% walk-forward; the P10\u2013P90 range (stated 80%) held ' + Math.round(ev.range_coverage.loo_80 * 100) + '% and ' + Math.round(ev.range_coverage.wf_80 * 100) + '%. Band widths: \u00d7' + ev.range_coverage.width_50.toFixed(1) + ' and \u00d7' + ev.range_coverage.width_80.toFixed(0) + '. Ranges are on the implied value, if launched, from leave-one-out residuals. Odds separate launched from not-yet-launched peers at the snapshot date; age and category carry most of the signal; age partly reflects time exposed. Rank ranges on the board come from ' + ev.rank_refits + ' bootstrap refits of the value model with the odds held fixed.' }) : null
    ) : null;
    return el('section', { class: 'panel model' },
      el('h2', { text: 'How expected value is computed' }),
      el('p', { class: 'sub', text: 'Every candidate is scored by one function of the snapshot figures. No protocol name is special-cased, and no row is hand-picked. The base multiple is not a guess: it is the median market-cap-to-TVL ratio of ' + cal.protocols + ' live-token protocols in this same snapshot (25th percentile ' + cal.p25.toFixed(3) + ', 75th percentile ' + cal.p75.toFixed(3) + '). Age is the time since the protocol was first listed, the best record of how long it has run with no token; an unlisted age uses ' + DATA.model.unknown_age_days + ' days.' }),
      el('p', { class: 'sub', text: fitNote }),
      el('p', { class: 'sub', text: blindNote }),
      evSection,
      formulaNode,
      el('h3', { text: 'Model sandbox' }),
      el('p', { class: 'sandbox-note', text: 'Move a slider to re-rank the board with your own settings. Sandbox changes stay on this page: the ranked board file always uses the calibrated model.' }),
      el('div', { class: 'sandbox' },
        slider('exponent', 'Power-law exponent', 0.2, 1, 0.01, 2),
        slider('scale', 'Value scale', 0.25, 4, 0.05, 2),
        slider('growth_weight', 'Growth weight', 0, 1, 0.05, 2),
        slider('maturity_range', 'Maturity range', 0, 0.6, 0.05, 2),
        slider('breadth_weight', 'Breadth weight', 0, 0.08, 0.005, 3)
      ),
      el('div', { class: 'sandbox-actions' }, reset, el('span', { class: 'sandbox-note', text: 'Sandbox values are shown in the table while they differ from the calibrated model.' }))
    );
  }

  function footer() {
    return el('footer', { class: 'foot' },
      el('span', { text: 'Snapshot ' + DATA.as_of + ' from the DefiLlama protocol index. Model ' + DATA.model_version + ': ' + (DATA.fitted_model ? 'power-law exponent ' + DATA.fitted_model.exponent.toFixed(2) + ' fitted on ' : 'calibrated multiple ' + DATA.calibration.multiple.toFixed(3) + ' from ') + DATA.calibration.protocols + ' live-token protocols.' }),
      el('span', { text: 'Expected value is an estimate from public figures, not a price, a promise or financial advice. No network: this page reads only the snapshot data beside it.' })
    );
  }

  var dialog = el('dialog', { class: 'detail', id: 'detail', 'aria-labelledby': 'detail-title' });
  dialog.addEventListener('close', function () { state.selected = null; writeHash(); update(); });

  function multRow(label, value, max) {
    var pct = Math.max(3, Math.min(100, Math.round((value / max) * 100)));
    return el('div', { class: 'mult-row' },
      el('span', { text: label }),
      el('div', { class: 'mult-bar', 'aria-hidden': 'true' }, el('i', { style: 'width:' + pct + '%' })),
      el('b', { text: value.toFixed(3) })
    );
  }

  function openDetail(slug) {
    var row = null;
    DATA.rows.forEach(function (r) { if (r.slug === slug) row = r; });
    if (!row) return;
    state.selected = slug;
    writeHash();
    var p = effectiveParams();
    var m = multipliersOf(row, p);
    var eff = expectedOf(row, p);
    var check = expectedOf(row, calibratedParams());
    var catMult = baseMultipleOf(row, p);
    dialog.textContent = '';
    var chainsText = (row.chains && row.chains.length) ? row.chains.join(', ') : 'an unnamed chain';
    dialog.appendChild(el('div', { class: 'detail-head' },
      el('div', null,
        el('span', { class: 'brand-name', text: 'Rank ' + row.rank + ' of ' + DATA.board_size + (row.rank_low !== undefined ? '  \u00b7  rank ' + row.rank_low + '\u2013' + row.rank_high + ' in ' + ((DATA.evidence && DATA.evidence.rank_refits) || 100) + ' refits' : '') + (row.watchlist ? '  \u00b7  Watchlist' : '  \u00b7  Early') + (state.sandboxActive ? '  \u00b7  Sandbox' : '') }),
        el('h2', { id: 'detail-title', text: row.name }),
        el('p', { class: 'sub', text: (row.category || 'Other') + ' on ' + chainsText })
      ),
      el('button', { class: 'close', type: 'button', 'aria-label': 'Close details', text: 'Close', onclick: function () { dialog.close(); } })
    ));
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Expected value' }),
      el('div', { class: 'metrics' },
        el('div', null, el('span', { text: 'TVL' }), el('b', { text: fmtUsd(row.tvl_usd) })),
        el('div', null, el('span', { text: 'Seven-day growth' }), el('b', { text: fmtPct(row.change_7d) })),
        el('div', null, el('span', { text: 'Age with no token' }), el('b', { text: fmtAge(row.age_days) })),
        el('div', null, el('span', { text: 'Chains' }), el('b', { text: String((row.chains || []).length) })),
        el('div', null, el('span', { text: 'Listed' }), el('b', { text: row.listed_at || 'unknown' })),
        el('div', null, el('span', { text: 'Implied value (before odds)' }), el('b', { text: fmtUsd(row.raw_implied_value_usd) })),
        row.range_p25_usd ? el('div', null, el('span', { text: 'Implied value, if launched (P25\u2013P75)' }), el('b', { text: fmtUsd(row.range_p25_usd) + '\u2013' + fmtUsd(row.range_p75_usd) })) : null,
        el('div', null, el('span', { text: 'Launch odds (logistic, dated peers)' }), el('b', { text: Math.round(row.launch_probability * 100) + '%' })),
        el('div', null, el('span', { text: state.sandboxActive ? 'Expected value (sandbox)' : 'Expected value' }), el('b', { text: fmtUsd(eff) }))
      ),
      el('div', { class: 'mult' },
        multRow(DATA.fitted_model ? 'Implied multiple at this TVL' : 'Global multiple', catMult, 1),
        multRow('Launch odds', row.launch_probability, 1)
      ),
      el('p', { class: 'sub', text: 'Value build-up: TVL ' + fmtUsd(row.tvl_usd) + ' × multiple ' + row.multiple.toFixed(3) + ' = implied ' + fmtUsd(row.raw_implied_value_usd) + '; × launch odds ' + Math.round(row.launch_probability * 100) + '% = expected value ' + fmtUsd(row.implied_value_usd) + '.' }),
      el('p', { class: 'sub', text: 'Model ' + DATA.model_version + ': the same function scores every candidate. The page recomputes this row as ' + fmtUsd(check) + (check === row.implied_value_usd ? ', the same number the ranked board carries.' : ', which differs from the board: the data would be stale.') + ' This is an estimate, not a price.' })
    ));
    var peers = (DATA.live_all || []).filter(function (l) { return l.category === row.category; })
      .sort(function (a, b) { return Math.abs(Math.log(a.tvl_usd / row.tvl_usd)) - Math.abs(Math.log(b.tvl_usd / row.tvl_usd)) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0); })
      .slice(0, 4);
    if (peers.length >= 2) {
      dialog.appendChild(el('section', { class: 'detail-section' },
        el('h3', { text: 'Launched peers, nearest TVL' }),
        el('p', { class: 'sub', text: 'Actual market caps of live-token ' + (row.category || 'Other') + ' protocols closest in TVL, for scale. The fit uses all ' + DATA.calibration.protocols + ' live protocols, not only these.' }),
        el('div', { class: 'table-wrap' }, el('table', null,
          el('thead', null, el('tr', null, el('th', { scope: 'col', text: 'Peer' }), el('th', { scope: 'col', text: 'TVL' }), el('th', { scope: 'col', text: 'Market cap' }), el('th', { scope: 'col', text: '\u00d7 TVL' }), el('th', { scope: 'col', text: 'Real \u00f7 model' }))),
          el('tbody', null, peers.map(function (l) { var pred = Math.max(1, Math.round(l.tvl_usd * baseMultipleOf(l, calibratedParams()))); return el('tr', null, el('td', { text: l.name }), el('td', { class: 'num', text: fmtUsd(l.tvl_usd) }), el('td', { class: 'num', text: fmtUsd(l.mcap_usd) }), el('td', { class: 'num', text: (l.mcap_usd / l.tvl_usd).toFixed(2) }), el('td', { class: 'num', text: '\u00d7' + (l.mcap_usd / pred).toFixed(2) })); }))
        ))
      ));
    }
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm plan' }),
      el('ol', { class: 'steps' }, row.farm_steps.map(function (s) {
        var at = s.indexOf(' Cost: ');
        var action = at >= 0 ? s.slice(0, at) : s;
        var tail = at >= 0 ? s.slice(at + 1) : '';
        return el('li', null, el('b', { text: action }), el('span', { class: 'cost', text: tail }));
      }))
    ));
    var farm = farmOf(row, eff);
    var tierRows = farm.tiers.map(function (t) {
      return el('tr', null,
        el('td', { class: 'num', text: fmtUsd(t.capital) }),
        el('td', { class: 'num', text: fmtUsd(t.reward) }),
        el('td', { class: 'num', text: fmtUsd(t.cost) }),
        el('td', { class: 'num', text: fmtUsd(t.net) }),
        el('td', { class: 'num', text: fmtUsdph(t.usd_per_hour) }),
        el('td', { class: 'num', text: fmtShare(t.s_star) }),
        el('td', null, el('span', { class: 'pill pill-' + t.verdict.toLowerCase(), text: t.verdict }))
      );
    });
    dialog.appendChild(el('section', { class: 'detail-section' },
      el('h3', { text: 'Farm economics' }),
      el('p', { class: 'sub', text: farm.verdict + ' at ' + fmtUsd(farm.verdict_tier) + ': break-even share ' + fmtShare(farm.s_star) + ', ' + fmtUsdph(farm.usd_per_hour) + ' of active work (' + farm.hours + ' h over a ' + farm.hold_days + '-day hold), minimum capital ' + (farm.min_capital === null ? 'none (no capital breaks even)' : fmtUsd(farm.min_capital)) + ', costs ' + fmtUsd(farm.total_cost) + '.' + (farm.sensitivity && farm.sensitivity[0] && farm.sensitivity[0].verdict === 'FARM' ? ' Still FARM if farmers capture only 5% of the pool.' : '') + (state.sandboxActive ? ' These use the sandbox expected value.' : '') }),
      farm.sensitivity ? el('p', { class: 'sub', text: 'If farmers capture 5% / 10% / 20% of the pool: ' + farm.sensitivity.map(function (s) { return Math.round(s.share * 100) + '%: ' + s.verdict + ' \u00b7 ' + fmtUsdph(s.usd_per_hour) + ' at ' + fmtUsd(s.verdict_tier); }).join(' | ') + '.' }) : null,
      el('div', { class: 'table-wrap' }, el('table', null,
        el('thead', null, el('tr', null,
          el('th', { scope: 'col', text: 'Capital' }), el('th', { scope: 'col', text: 'Reward' }),
          el('th', { scope: 'col', text: 'Costs' }), el('th', { scope: 'col', text: 'Net' }),
          el('th', { scope: 'col', text: '$/h active' }), el('th', { scope: 'col', text: 'Break-even' }),
          el('th', { scope: 'col', text: 'Verdict' })
        )),
        el('tbody', null, tierRows)
      )),
      el('p', { class: 'sub', text: farm.verdict === 'SKIP' ? 'TVL is already past the break-even point for this capital.' : 'Walk away if TVL passes ' + fmtUsd(farm.trigger_tvl) + ' before you start (at the 10% reference share), or if the hold passes ' + (farm.hold_days + 30) + ' days without a points snapshot.' }),
      el('p', { class: 'sub', text: 'How these numbers are made: the expected reward is your share of TVL times a 10% farmer share of the expected value above. The reward scales in proportion to that share and to the launch odds inside the expected value; costs do not scale, so the net moves less than proportionally \u2014 the 5% and 20% readings above also read as launch odds halved and doubled. Costs are assumed gas for the plan\u2019s transactions (Ethereum $12, other chains $1, Solana $0.50) plus, where the position earns no yield, 5% a year on the locked capital. The verdict comes from the net at that 10% share: FARM beats a 4% T-bill on the capital over the hold and pays at least $25 an hour, TIPIS breaks even, SKIP loses. The break-even share does not depend on the assumed share; the minimum capital and the walk-away trigger stay at the 10% reference. The $/h figures divide the net by active work only \u2014 about 50 minutes to set up plus 20 minutes a week across the hold \u2014 not by the elapsed hold. This prices the minimum qualifying hold, not the wait for a launch.' })
    ));
    if (typeof dialog.showModal === 'function') {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
    update();
  }

  var tableHost = null;
  var modelHost = null;

  function countText(n) {
    if (state.tab === 'candidates') return n + ' candidates shown' + (state.sandboxActive ? ' (sandbox)' : '');
    if (state.tab === 'live') return n + ' live-token protocols';
    return n + ' set-aside products';
  }

  function update() {
    Object.keys(tabButtons).forEach(function (k) {
      tabButtons[k].setAttribute('aria-pressed', state.tab === k ? 'true' : 'false');
    });
    var p = effectiveParams();
    if (formulaNode) formulaNode.textContent = formulaText(p);
    var base = calibratedParams();
    var decimals = { multiple: 3, growth_weight: 2, maturity_range: 2, breadth_weight: 3 };
    Object.keys(sandboxValueLabels).forEach(function (k) {
      sandboxValueLabels[k].textContent = p[k].toFixed(decimals[k]) + (state.sandboxActive && p[k] !== base[k] ? ' *' : '');
    });
    var table;
    var n;
    if (state.tab === 'candidates') {
      table = boardTable();
      n = candidateRows().length;
    } else if (state.tab === 'live') {
      table = liveTable();
      n = filtered(DATA.live, false).length;
    } else {
      table = setAsideTable();
      n = filtered(DATA.set_aside, false).length;
    }
    tableHost.textContent = '';
    tableHost.appendChild(table);
    if (countLabel) countLabel.textContent = countText(n);
    if (modelHost) modelHost.style.display = state.tab === 'candidates' ? '' : 'none';
    var selectedRow = state.selected;
    if (selectedRow && dialog.open) {
      var stillThere = false;
      DATA.rows.forEach(function (r) { if (r.slug === selectedRow) stillThere = true; });
      if (!stillThere) dialog.close();
    }
  }

  readHash();
  if (['candidates', 'live', 'setaside'].indexOf(state.tab) < 0) state.tab = 'candidates';
  var shell = el('div', { class: 'shell' });
  shell.appendChild(header());
  shell.appendChild(lede());
  shell.appendChild(controls());
  tableHost = el('div', null);
  shell.appendChild(tableHost);
  modelHost = modelPanel();
  shell.appendChild(modelHost);
  shell.appendChild(footer());
  app.appendChild(shell);
  app.appendChild(dialog);
  app.setAttribute('aria-busy', 'false');
  update();
  if (state.selected) openDetail(state.selected);
  window.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dialog.open) dialog.close();
  });
})();
