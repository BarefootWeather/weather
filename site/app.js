'use strict';
const byId = id => document.getElementById(id);
const areaView = document.documentElement?.dataset?.view === 'area';
const stationView = document.documentElement?.dataset?.view === 'station';
const controls = ['metric', 'horizon', 'days'];
let currentData = null;
let currentStatus = null;
let selectedSource = '';
let comparisonRequest = 0;
let statusRequest = 0;
let statusError = false;
let comparisonLoading = true;
let comparisonError = '';
const collectingMessage = 'We’re saving the forecasts as they arrive. Once we have station readings for those same hours, we’ll show how they compare.';
const rainfallMethodMessage = 'Hourly rain estimates exclude snow. Upload timing can leave gaps, so some rainy periods won’t appear.';

function when(value) {
  if (value == null) return 'Not yet';
  return new Date(value * 1000).toLocaleString('en-US', { timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function value(value, digits = 1) { return value == null ? '—' : Number(value).toFixed(digits); }
function elt(tag, text, className) {
  const n = document.createElement(tag);
  if (text != null) n.textContent = String(text);
  if (className) n.className = className;
  return n;
}
function isoAge(seconds) {
  if (seconds == null) return 'No station readings yet';
  const minutes = Math.max(0, Math.floor((Date.now() / 1000 - seconds) / 60));
  return minutes <= 1 ? 'Latest: just now' : minutes < 120 ? `Latest: ${minutes} minutes ago` : `Latest: ${when(seconds)}`;
}
function healthCard(item) {
  const box = elt('div', null, 'health');
  const title = elt('div', null, 'health-title');
  title.append(elt('span', item.source));
  const limit = item.source === 'NWS' || item.source === 'ECMWF IFS' || currentStatus.forecast_providers.includes(item.source)
    ? 8 * 3600 : item.source === 'Rainfall history' ? 3600 : 1200;
  const stale = item.last_success_at != null && Date.now() / 1000 - item.last_success_at > limit;
  const state = item.last_error ? 'UPDATE FAILED' : item.last_success_at == null ? 'WAITING FOR FIRST UPDATE' : stale ? 'NO RECENT UPDATE' : 'LAST UPDATE OK';
  title.append(elt('span', state, 'health-state' + (item.last_error ? ' error' : item.last_success_at == null ? ' pending' : stale ? ' stale' : '')));
  box.append(title, elt('div', `Last received: ${when(item.last_success_at)}`, 'health-time'));
  if (item.last_error) box.append(elt('div', 'We couldn’t get the latest update.', 'health-error'));
  return box;
}
async function json(path) {
  const signal = typeof AbortSignal !== 'undefined' ? AbortSignal.timeout?.(15000) : undefined;
  const response = await fetch(`${path}?t=${Date.now()}`, { cache: 'no-store', signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}
async function loadStatus() {
  const request = ++statusRequest;
  let s;
  try {
    s = await json('./data/status.json');
    if (stationView && s?.scope !== 'station') throw new Error('Unexpected dashboard feed');
  } catch (error) {
    if (request !== statusRequest) return;
    statusError = true;
    byId('retry').hidden = false;
    byId('status-label').textContent = 'Couldn’t check for updates';
    if (areaView) return renderOutlook();
    if (!currentStatus) {
      const option = elt('option', 'Forecast updates unavailable');
      option.value = '';
      byId('source').replaceChildren(option);
      byId('source').disabled = true;
    }
    drawChart();
    renderAlmanac();
    return;
  }
  if (request !== statusRequest) return;
  statusError = false;
  byId('retry').hidden = true;
  if (areaView) {
    currentStatus = s?.scope === 'area' ? s : null;
    byId('last-seen').textContent = currentStatus ? 'Updated ' + when(s.published_at) + ' MT' : '';
    return renderOutlook();
  }
  currentStatus = s;
  byId('site-name').textContent = s.site;
  const o = s.latest || {};
  byId('rain-summary').hidden = !s.latest;
  const gust = s.conditions?.gust_mph;
  byId('station-summary').textContent = s.latest ? [
    value(o.temperature_f) + '°F', value(o.humidity_pct, 0) + '% humidity', value(o.wind_mph) + ' mph wind',
    ...(Number.isFinite(gust) ? [rounded(gust) + ' mph gust'] : []),
  ].join(' · ') : '';
  byId('current-rain').textContent = o.rain_daily_in == null ? 'Daily rain unavailable' : `${Number.isFinite(o.observed_at) && dayKey(o.observed_at) === dayKey(nowSeconds()) ? 'Rain today' : 'Daily rain at reading'} ${value(o.rain_daily_in, 2)} in`;
  byId('rain-rate').textContent = o.rain_rate_in_hr == null ? 'Rate unavailable' : `Rate ${value(o.rain_rate_in_hr, 2)} in/hr`;
  byId('obs-count').textContent = Number(s.counts.observations).toLocaleString();
  byId('snapshot-count').textContent = `${Number(s.counts.forecasts).toLocaleString()} hourly forecast entries saved`;
  byId('last-seen').textContent = isoAge(o.observed_at);
  const failed = s.sources.some(item => item.last_error);
  byId('status-label').textContent = s.mode === 'demo' ? 'DEMO READINGS' : failed ? 'Check station updates' :
    o.observed_at ? (isFresh(o.observed_at, Date.now()/1000) ? 'Station updated recently' : 'No recent station reading') : 'Waiting for our first reading';
  byId('demo-banner').hidden = s.mode !== 'demo';
  byId('demo-banner').textContent = s.mode === 'demo' ? 'DEMO READINGS · These are sample conditions and results.' : '';
  renderConditions(s.conditions || {});
  const health = byId('source-health');
  health.replaceChildren();
  if (!s.sources.length) health.append(elt('p', 'We’re waiting for the first station and forecast updates.', 'subtle'));
  s.sources.forEach(item => health.append(healthCard(item)));
  if (s.configured && !s.configured.station && s.mode !== 'demo') health.prepend(elt('p', 'Our station connection hasn’t been set up yet.', 'health-error'));
  if (s.configured && !s.configured.coordinates && s.mode !== 'demo') health.prepend(elt('p', 'The forecast location hasn’t been set up yet.', 'health-error'));
  updateSources();
  renderSnapshot();
  renderAlmanac();
  if (currentData) renderLeaderboard();
  drawChart();
}
function renderConditions(data) {
  const show = (id, reading, format) => {
    byId(id).textContent = Number.isFinite(reading) ? format(reading) : '—';
  };
  show('feels-like', data.feels_like_f, n => rounded(n) + '°F');
  show('dew-point', data.dew_point_f, n => rounded(n) + '°F');
  show('wind-from', data.wind_direction_deg, n => {
    const compass = 'N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split(' ');
    return compass[Math.round(n / 22.5) % 16] + ' · ' + Math.round(n) + '°';
  });
  show('pressure', data.pressure_hpa, n => rounded(n) + ' hPa');
  show('pressure-change', data.change_3h_hpa, n => (n > 0 ? '+' : '') + value(n) + ' hPa');
  show('uv', data.uv_index, n => String(rounded(n)));
  show('solar', data.solar_wm2, n => rounded(n) + ' W/m²');
}

function renderV2() {
  const screen = byId('v2-comparison');
  if (!screen || typeof window === 'undefined') return;
  const data = currentStatus?.forecast_v2;
  const metric = byId('v2-field').value;
  const lead = byId('v2-lead').value;
  const unit = {temperature_f:'°F',dew_point_f:'°F',humidity_pct:'%',wind_mph:'mph'}[metric];
  const names = {nws:'NWS',last:'Latest reading',blend:'Best Match',hrrr:'HRRR',gfs:'GFS',ifs:'IFS',
    fast:'1 h decay',fixed:'2 h decay',slow:'4 h decay',dynamic:'Adaptive decay',history:'Historical bias',
    trend:'Trend',ridge:'Ridge regression',ensemble:'Weighted ensemble',derived:'Derived',selected:'V2 as issued'};
  const reasons = {stale:'Station input stale or missing',short:'Insufficient history',no_gain:'No clear improvement',
    no_nws:'NWS unavailable',consistent:'Consistent with temperature',qualified:'Passed paired checks'};
  const scores = byId('v2-scores');
  screen.replaceChildren();
  scores.replaceChildren();
  function table(host,caption,headers,rows) {
    const wrap=elt('div',null,'table-scroll');
    wrap.tabIndex=0;
    wrap.setAttribute('role','region');
    wrap.setAttribute('aria-label',caption);
    const grid=elt('table');
    grid.setAttribute('aria-label',caption);
    const head=elt('thead'), tr=elt('tr'), body=elt('tbody');
    headers.forEach(s=>tr.append(elt('th',s)));
    head.append(tr);
    for (const row of rows) {
      const line=elt('tr');
      row.forEach((s,i)=>{
        const cell=elt(i?'td':'th',s);
        cell.dataset.heading=headers[i];
        line.append(cell);
      });
      body.append(line);
    }
    grid.append(head,body);
    wrap.append(grid);
    host.append(wrap);
  }
  const now=Date.now()/1000;
  const stale=data?.issued && (now-data.issued>4500 || data.issued>now+180);
  const rows=stale ? [] : (data?.hours || []).filter(([t,,fields])=>t>now && fields[metric]);
  byId('v2-message').textContent=(statusError?'Update failed. ':'')+(stale?'Last issue is stale. Waiting for a new forecast.':
    !data?'Experimental archive unavailable.':!rows.length?'No current verified inputs for this measurement.':
    'Saved '+when(data.issued)+' MT · '+unit+' · '+(rows.some(r=>r[2][metric].range)?
      'Empirical ranges shown where supported.':'Too little evidence for reliable uncertainty ranges.'));
  if (rows.length) {
    const cols=['nws','gfs','hrrr','ifs','blend'].filter(k=>k==='nws'||rows.some(r=>r[2][metric].external[k]));
    table(screen,'Forecasts in '+unit,['Target · MT','V2','Method','Reason','Range',...cols.map(k=>names[k])],
      rows.map(([t,,fields])=>{
        const r=fields[metric];
        return [when(t),value(r.value),names[r.method],reasons[r.why],
          r.range?r.range.map(v=>value(v)).join(' to '):'—',...cols.map(k=>value(r.external[k]?.[0]))];
      }));
    const captions=cols.map(k=>{
      const times=[...new Set(rows.map(r=>r[2][metric].external[k]?.[1]).filter(Boolean))];
      return times.length ? names[k]+' '+times.map(when).join(', ') : names[k]+' unavailable';
    });
    screen.append(elt('p','Forecast receipts · MT · '+captions.join(' · '),'note'));
  }
  const stats=data?.scores?.[metric]?.[lead];
  const pairs=Object.entries(stats?.pairs || {});
  byId('v2-sample').textContent=!stats?'Scores unavailable.':`${stats.total} verified hours · 60 days · ${stats.intervals?
    stats.covered+' of '+stats.intervals+' issued ranges contained the reading.':'No verified ranges yet.'} ${pairs.length?
    'Average absolute miss in '+(unit==='%'?'percentage points':unit)+'. Read across each row.':'Waiting for shared outcomes.'}`;
  if (pairs.length) table(scores,'Paired absolute errors',['Method','Hours','Miss','NWS','Latest reading'],
    pairs.map(([k,[count,mae,nws,last]])=>[names[k],count,value(mae,2),value(nws,2),value(last,2)]));
}

function renderReadiness() {
  const results = byId('ready-results');
  if (!results || typeof window === 'undefined') return;
  const data = currentStatus?.forecast_v2?.readiness;
  const field = byId('ready-field').value;
  const lead = byId('ready-lead').value;
  const view = data?.fields?.[field]?.[lead];
  const cover = data?.coverage?.[field];
  const state = byId('ready-state');
  results.hidden = true;
  if (!view || !cover || !data.minimum || !view.counts || !view.events ||
      !Array.isArray(cover.seasons) || !Array.isArray(view.periods) || view.periods.length !== 2) {
    state.textContent = 'Readiness data unavailable. The live forecast works independently.';
    return;
  }
  const now = Date.now()/1000;
  const stale = statusError || !isFresh(data.at, now);
  const labels = {
    days:'Well-sampled days', pairs:'Paired forecast hours', blocks:'Three-day blocks',
    daypart:'Hours in least sampled 6-hour period', light:'Blocks with wind below 10 mph', windy:'Blocks with wind ≥10 mph'
  };
  if (!Number.isFinite(cover.slots) || !Number.isFinite(cover.expected) ||
      !view.periods.every(p=>p && p.errors && Number.isInteger(p.paired)) ||
      Object.keys(labels).some(k=>!Number.isInteger(view.counts[k]) || !(data.minimum[k]>0))) {
    state.textContent = 'Readiness data incomplete. Waiting for an update.';
    return;
  }
  const checks = byId('ready-checks');
  checks.replaceChildren();
  let met = 0;
  for (const [key, title] of Object.entries(labels)) {
    const count = view.counts[key], min = data.minimum[key];
    const label = elt('label',title);
    const bar = elt('progress');
    bar.max = min;
    bar.value = Math.min(count,min);
    bar.setAttribute('aria-valuetext',count+' of '+min+' required');
    label.append(elt('strong',count+' / '+min),bar);
    checks.append(label);
    if (count >= min) met++;
  }
  state.textContent = stale ? 'Stale snapshot · Waiting for a fresh readiness update.' :
    view.fault ? 'Last trial attempt failed. The next hourly run will retry.' :
    !view.ready ? 'Gathering evidence · '+met+' of '+Object.keys(labels).length+' checks met.' :
    view.latest && now-view.latest<=4500 ? 'Testing in the background · Last saved '+when(view.latest)+' MT.' :
    'Minimums met · Waiting for the next eligible hourly forecast.';
  byId('ready-window').textContent = 'Last 90 days · '+cover.slots.toLocaleString('en-US')+' of '+
    cover.expected.toLocaleString('en-US')+' quarter hours measured · Checked '+when(data.at)+' MT';
  if (!stale && !view.counts.pairs && view.pending) {
    byId('ready-window').textContent += '. The '+when(view.pending)+
      ' MT forecast can be scored after '+when(view.pending+720)+' MT if a matching reading arrives.';
  }
  byId('ready-seasons').textContent = 'Well-sampled days in the past year · '+
    ['Winter','Spring','Summer','Fall'].map((s,i)=>s+' '+cover.seasons[i]).join(' · ');
  byId('ready-events').textContent = 'Three-day blocks with paired observations · Freezing '+view.events.freeze+
    ' · Heat (≥90°F) '+view.events.heat+' · Wind (≥15 mph) '+view.events.wind+
    '. Blocks can overlap across conditions. Independent storm count unknown.';
  const host = byId('ready-test');
  host.replaceChildren();
  const [before, recent] = view.periods;
  const unit = {temperature_f:'°F',dew_point_f:'°F',humidity_pct:'percentage points',wind_mph:'mph'}[field];
  const names = {trial:'Trial',nws:'NWS',last:'Latest reading',selected:'V2',fixed:'Fixed correction',
    ridge:'Ridge',gfs:'GFS',hrrr:'HRRR',ifs:'IFS'};
  if (!before.saved && !recent.saved) {
    host.append(elt('p','No trial forecasts have been verified in the past 90 days.','note'));
  } else {
    const finding = recent.state==='short' ? 'Too little recent evidence to judge a change.' :
      recent.state==='no_gain' ? (before.state==='gain' ? 'Earlier gains did not hold up.' : 'No clear recent gain.') :
      before.state==='gain' ? 'Both windows passed the error checks. Seasonal review is still needed.' :
      'Recent gains need replication.';
    host.append(elt('p',finding,'note'));
    for (const [i, p] of view.periods.entries()) {
      host.append(elt('p',(i?'Latest':'Earlier')+' 45 days · '+p.saved+' trial outcomes · '+
        p.paired+' of '+p.eligible+' eligible hours shared across '+p.blocks+' blocks','note'));
      if (p.paired) host.append(elt('p','Average miss in '+unit+' · '+Object.entries(p.errors)
        .map(([key,v])=>names[key]+' '+value(v,2)).join(' · '),'note'));
    }
  }
  host.append(elt('p','Trial version · '+data.version,'subtle'));
  results.hidden = false;
}

function renderLocalPredictions() {
  renderV2();
  renderReadiness();
  const experiment = currentStatus?.local_predictions;
  const metric = byId('local-metric').value || 'temperature_f';
  const mode = byId('local-evaluation').value || 'recorded';
  const horizon = byId('local-horizon').value || '0-1';
  const unit = {temperature_f: '°F', dew_point_f: '°F', humidity_pct: '%', wind_mph: 'mph'}[metric];
  const errorUnit = metric === 'humidity_pct' ? 'percentage points' : unit;
  const adaptive = Boolean(experiment?.adaptive_enabled);
  const methodLabels = {local: 'Bias-corrected NWS', nws: 'NWS', persistence: 'Latest reading'};
  byId('local-forecast-label').textContent = adaptive ? 'ADAPTIVE FORECAST' : 'LOCAL BLEND';
  byId('local-unit').textContent = `(${unit})`;
  byId('local-mae-unit').textContent = `(${errorUnit})`;
  const outlook = byId('local-outlook');
  outlook.replaceChildren();
  const fresh = isFresh(experiment?.last_issued_at,Date.now()/1000);
  const future = fresh ? (experiment?.future?.[metric] || []).filter(p => p.valid_at > Date.now() / 1000) : [];
  for (const prediction of future) {
    const row = elt('tr');
    row.append(elt('td', when(prediction.valid_at)));
    const predictionCell = elt('td', value(adaptive ? prediction.adaptive : prediction.local));
    if (adaptive) predictionCell.append(elt('div', methodLabels[prediction.selected_method] || '', 'method-choice'));
    row.append(predictionCell, elt('td', value(prediction.nws)), elt('td', value(prediction.persistence)));
    outlook.append(row);
  }
  byId('local-issued').textContent = future.length
    ? `${adaptive ? 'Adaptive forecast' : 'Experiment v1'} · Saved ${when(experiment.last_issued_at)}. All predictions use inputs available at that time.`
    : 'Waiting for fresh station readings and NWS forecasts for this measurement. Predictions pause when either input is too old.';
  if (statusError) byId('local-issued').textContent += ' We couldn’t refresh these results; showing the last loaded data.';
  const learning = experiment?.learning;
  byId('local-learning-note').textContent = adaptive && learning
    ? `We use only outcomes available before each prediction, looking back ${learning.window_days} days. Until we have ${learning.min_hours} matched hours spanning at least ${learning.min_span_days} days for a measurement and range, we use NWS.` : '';
  const choice = fresh ? experiment?.selection?.[metric]?.[horizon] : null;
  byId('local-selection-note').textContent = !adaptive ? '' : !choice
    ? 'The next method choice will appear with a fresh prediction for this range.'
    : choice.basis === 'no_anchor' ? 'Using NWS because a reference forecast for the station time is missing.'
    : choice.basis === 'fallback'
      ? `Next predictions in this range use NWS while learning: ${choice.matched_hours} matched hours spanning ${value(choice.span_days, 1)} days are available.`
      : `Next predictions in this range use ${choice.label}, with the lowest recent average miss (${value(choice.mae, 2)} ${errorUnit}) on ${choice.matched_hours} training hours. ${choice.saved_hours} hours use saved forecasts; ${choice.matched_hours - choice.saved_hours} use archived candidate replay. This is training evidence, not the adaptive forecast’s future accuracy.`;
  if (!future.length) {
    const row = elt('tr'), cell = elt('td', 'No current experimental predictions.');
    cell.setAttribute('colspan', '4'); row.append(cell); outlook.append(row);
  }
  byId('local-evaluation-note').textContent = mode === 'legacy'
    ? 'ORIGINAL SAVED FORECASTS · The first version blended the raw station reading with future NWS values. These scores are kept separate.'
    : mode === 'replay'
    ? 'HISTORICAL REPLAY — candidate forecasts reconstructed later from archived inputs available at each simulated prediction time. These are not forecasts saved at the time. Adaptive choices are never applied retrospectively to this replay.'
    : 'SAVED IN ADVANCE — the adaptive forecast, its method choice, and all benchmarks are frozen before their target hour. Only predictions saved by this adaptive version count here.';
  const score = experiment?.accuracy?.[mode]?.[metric]?.[horizon];
  const hours = score?.matched_hours || 0;
  const methods = score?.methods || [
    ...(adaptive && mode === 'recorded' ? [{label: 'Adaptive forecast · experimental', mae: null}] : []),
    {label: 'Local blend · experimental', mae: null}, {label: 'NWS', mae: null},
    {label: 'Latest station reading', mae: null},
  ];
  const body = byId('local-accuracy');
  body.replaceChildren();
  for (const method of methods) {
    const row = elt('tr');
    row.append(elt('td', method.label), elt('td', value(method.mae, 2)), elt('td', hours));
    body.append(row);
  }
  byId('local-score-note').textContent = mode === 'legacy' && metric === 'dew_point_f'
    ? 'The original version did not predict dew point. Choose Saved predictions or Historical replay.'
    : !hours
    ? mode === 'replay' ? 'No complete archived input and observation matches for this range.'
      : 'No completed, matching hours yet. Saved results start with this version; older readings do not count as adaptive predictions saved in advance.'
    : `${hours} shared ${hours === 1 ? 'hour' : 'hours'}${hours < (experiment?.min_samples || 12) ? ' · Provisional: fewer than 12 matching hours.' : '.'} A short record can change quickly; a lower error here does not establish skill in other seasons or storms.`;
}
function renderSnapshot() {
  const grid = byId('snapshot-values');
  grid.replaceChildren();
  const metric = byId('snapshot-metric').value || 'temperature_f';
  const snapshot = currentStatus?.snapshot?.[metric];
  if (!currentStatus || !snapshot || snapshot.observed_at == null || snapshot.station == null) {
    byId('snapshot-time').textContent = currentStatus ? 'We’re waiting for a station reading for this measurement.' : 'Loading the latest comparison…';
    return;
  }
  const unit = {temperature_f: '°F', dew_point_f: '°F', humidity_pct: '%', wind_mph: 'mph', rain_in: 'in'}[metric];
  const digits = metric === 'rain_in' ? 3 : metric === 'humidity_pct' ? 0 : 1;
  const offset = snapshot.forecast_at == null ? null : Math.round(Math.abs(snapshot.forecast_at - snapshot.observed_at) / 60);
  const timing = offset ? ` (${offset} ${offset === 1 ? 'minute' : 'minutes'} ${snapshot.forecast_at > snapshot.observed_at ? 'after' : 'before'} the reading)` : '';
  byId('snapshot-time').textContent = `${metric === 'rain_in' ? 'Station hour ending' : 'Station reading'} ${when(snapshot.observed_at)}${snapshot.forecast_at == null ? ' · No forecast hour is close enough to match.' : ` · Forecast for ${when(snapshot.forecast_at)}${timing}`}`;
  if (snapshot.temperature_screen === 'unknown')
    byId('snapshot-time').textContent += ' Insufficient temperature coverage. This hour is excluded from rankings.';
  if (snapshot.cold) byId('snapshot-time').textContent += ' At or below 34°F during this hour. Snow or ice may affect the gauge, so this hour is excluded from rankings.';
  const station = elt('div', null, 'snapshot-item');
  station.append(elt('span', 'Our station', 'subtle'), elt('strong', `${value(snapshot.station, digits)} ${unit}`));
  grid.append(station);
  currentStatus.forecast_providers.forEach(provider => {
    const box = elt('div', null, 'snapshot-item');
    const forecast = snapshot.providers?.[provider];
    box.append(elt('span', provider, 'subtle'));
    if (forecast && Number.isFinite(forecast.value)) {
      const difference = forecast.value - snapshot.station;
      box.append(elt('strong', `${value(forecast.value, digits)} ${unit}`),
        elt('div', `${difference >= 0 ? '+' : ''}${value(difference, digits)} ${unit} from station · saved ${when(forecast.issued_at)}`, 'subtle'));
    } else {
      box.append(elt('strong', '—'), elt('div', metric === 'rain_in' && provider === 'NWS' ? 'No rainfall amounts' : 'No matching forecast', 'subtle'));
    }
    grid.append(box);
  });
}
function sourceHealth(provider) {
  return currentStatus?.sources.find(item => item.source === provider) || {};
}
function sourceResult(provider) {
  return currentData?.providers.find(item => item.provider === provider);
}
function sourceState(provider) {
  const health = sourceHealth(provider);
  if (currentData?.unsupported_providers?.includes(provider)) return 'No rainfall amounts';
  if (health.last_error) return 'Update failed';
  const result = sourceResult(provider);
  if (result?.rank != null) return 'Ready to compare';
  if (currentData?.metric === 'rain_in' && result?.sample_count > 0 && !currentData.wet_hours)
    return 'Waiting for a wet hour';
  if (result && result.available_hours >= currentData.min_samples) return 'Separate comparison';
  return health.last_success_at != null ? 'Saving forecasts' : 'Waiting for first update';
}
function updateSources() {
  // Configuration owns availability; historical scoring never adds or removes a source.
  if (!currentStatus) return;
  const available = currentStatus.forecast_providers;
  if (!available.includes(selectedSource)) selectedSource = available[0] || '';
  const select = byId('source');
  select.replaceChildren();
  if (!available.length) {
    const option = elt('option', 'No forecasts set up yet');
    option.value = '';
    select.append(option);
  }
  available.forEach(provider => {
    const option = elt('option', `${provider} · ${sourceState(provider)}`);
    option.value = provider;
    select.append(option);
  });
  select.disabled = !available.length;
  select.value = selectedSource;
}
async function loadComparison() {
  const request = ++comparisonRequest;
  currentData = null;
  comparisonLoading = true;
  comparisonError = '';
  byId('match-count').textContent = 'Loading the comparisons…';
  byId('mae-unit').textContent = '';
  byId('leaderboard').replaceChildren();
  byId('leaderboard-detail').replaceChildren();
  byId('leaderboard-note').textContent = '';
  const rainfall = byId('metric').value === 'rain_in';
  comparisonHeadings(rainfall);
  byId('measurement-note').hidden = !rainfall && byId('metric').value !== 'dew_point_f';
  byId('measurement-note').textContent = rainfall
    ? rainfallMethodMessage : byId('metric').value === 'dew_point_f'
      ? 'We estimate dew point from temperature and relative humidity for each forecast and for the station. Both sensors must be within 12 minutes of the target.' : '';
  byId('station-legend').textContent = rainfall ? 'Our station (hourly estimate)' : 'Our station';
  byId('chart').setAttribute('aria-label', rainfall ? 'Estimated hourly station rainfall compared with the saved forecast, in inches' : 'Our station readings compared with the saved forecast');
  updateSources();
  drawChart();
  const query = new URLSearchParams(Object.fromEntries(controls.map(id => [id, byId(id).value])));
  let data;
  try {
    data = await json('./data/comparisons/' + query.get('metric') + '-' + query.get('horizon') + '-' + query.get('days') + '.json');
  } catch (error) {
    if (request !== comparisonRequest) return;
    currentData = null;
    comparisonLoading = false;
    comparisonError = 'We couldn’t load the comparisons. Please try again later.';
    byId('leaderboard').replaceChildren();
    byId('match-count').textContent = 'Comparison unavailable';
    byId('mae-unit').textContent = '';
    byId('leaderboard-note').textContent = comparisonError;
    updateSources();
    drawChart();
    return;
  }
  if (request !== comparisonRequest) return;
  currentData = data;
  comparisonLoading = false;
  byId('match-count').textContent = data.is_comparable ? `${data.matched_hours} hours compared` : 'Waiting for more matching hours';
  byId('mae-unit').textContent = data.metric === 'rain_in' ? '' : `(${data.unit})`;
  renderLeaderboard();
  byId('leaderboard-note').textContent = data.is_comparable
    ? `Based on ${data.matched_hours} of the same station hours. Short histories can change quickly.`
    : `Scores need at least ${data.min_samples} matching hours from two different forecast sources. Each forecast is saved ahead of time, then checked against our station.`;
  byId('leaderboard-note').textContent += ' Best Match can use HRRR here, so we don’t rank those two against each other.';
  if (data.metric === 'rain_in' && data.is_comparable && data.wet_hours === 0) {
    byId('leaderboard-note').textContent += ' No shared hour reached 0.01 in of rain. Rankings need at least one wet hour.';
  }
  if (data.is_comparable) byId('leaderboard-note').textContent += data.town_only === false ?
    ' Earlier locations included. No ranking.' : ' Exploratory order requires 168 hours across 14 UTC dates and, for rain, five wet 72-hour blocks.';
  updateSources();
  drawChart();
}
function comparisonHeadings(rain) {
  byId('score-name').textContent = rain ? 'RAIN CSI' : 'AVG. MISS';
  byId('rank-description').textContent = rain
    ? 'We count 0.01 in or more as rain. Higher CSI is better. A perfect score is 1.'
    : 'We check each forecast against the same station hours. A smaller average miss is better.';
  byId('detail-description').textContent = rain
    ? 'Ties go to the smaller average miss on observed wet hours. Counts show hits, misses and false alarms, in that order.'
    : 'High / low shows the direction of the errors. RMSE gives more weight to larger misses.';
  byId('detail-one').textContent = rain ? 'HITS / MISSES / FALSE ALARMS' : 'HIGH / LOW';
  byId('detail-two').textContent = rain ? 'WET-HOUR MAE (in)' : 'RMSE';
}
function renderLeaderboard() {
  const data = currentData;
  if (!data) return;
  const rain = data.metric === 'rain_in';
  comparisonHeadings(rain);
  if (rain) {
    byId('measurement-note').hidden = false;
    byId('measurement-note').textContent = rainfallMethodMessage +
      ` ${data.observation_hours ?? 0} station hours have usable rain totals. ${data.cold_hours ?? 0} hours at or below 34°F excluded for possible snow or ice. ${data.unknown_temperature_hours ?? 0} hours excluded for incomplete temperature coverage. ${data.wet_hours ?? 0} shared wet hours.`;
  }
  const body = byId('leaderboard');
  const detail = byId('leaderboard-detail');
  body.replaceChildren();
  detail.replaceChildren();
  const available = currentStatus?.forecast_providers;
  const results = data.providers.filter(row => !available || available.includes(row.provider));
  const names = [...(available || []), ...results.map(row => row.provider)];
  const unique = [...new Set(names)];
  const showRanks = data.town_only && data.matched_hours >= 168 && data.sample_days >= 14 && (!rain || data.wet_blocks >= 5);
  if (!showRanks) results.sort((a,b)=>available ? available.indexOf(a.provider)-available.indexOf(b.provider) : a.provider.localeCompare(b.provider));
  const ordered = [...results.map(row => row.provider), ...unique.filter(name => !results.some(row => row.provider === name))];
  if (!ordered.length) {
    const row = elt('tr');
    const td = elt('td', `We’re building up some weather history. Rankings need at least ${data.min_samples} of the same hours to compare.`);
    td.colSpan = 4;
    row.append(td);
    body.append(row);
  }
  ordered.forEach(provider => {
    const result = data.providers.find(row => row.provider === provider) || {provider, rank: null, mae: null, bias: null, rmse: null, sample_count: 0, available_hours: 0};
    const row = elt('tr');
    const rank = showRanks ? result.rank : null;
    const hours = result.sample_count || (data.unsupported_providers?.includes(provider) ? 'No rainfall amounts' :
      sourceHealth(provider).last_error ? 'Update failed' : result.available_hours ? `${result.available_hours} matched · not ranked` : 'Waiting for matches');
    const noEvents = result.hits === 0 && result.misses === 0 && result.false_alarms === 0;
    const score = rain ? (noEvents ? 'No rain events to score' : value(result.csi, 3)) : value(result.mae, 2);
    const values = [rank || '—', result.provider, score, hours];
    values.forEach((entry, i) => {
      const cell = elt('td', entry);
      if (rain && i === 2 && result.hits != null) {
        const counts = [
          result.hits + (result.hits === 1 ? ' hit' : ' hits'),
          result.misses + (result.misses === 1 ? ' miss' : ' misses'),
          result.false_alarms + (result.false_alarms === 1 ? ' false alarm' : ' false alarms'),
        ];
        cell.append(elt('small', counts.join(' · '), 'rain-events'));
      }
      if (i === 0) cell.className = rank ? 'rank' : 'neutral';
      row.append(cell);
    });
    body.append(row);
    const extra = elt('tr');
    const details = rain ? [result.provider,
      result.hits == null ? '—' : [result.hits, result.misses, result.false_alarms].join(' / '),
      value(result.wet_mae, 4)] : [result.provider, result.bias == null ? '—' : (result.bias >= 0 ? '+' : '') + value(result.bias, 2),
      result.rmse == null ? '—' : value(result.rmse, 2)];
    details.forEach(entry => extra.append(elt('td', entry)));
    detail.append(extra);
  });
}
function svg(tag, attrs, content) {
  const e = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, String(v)));
  if (content != null) e.textContent = content;
  return e;
}
function drawChart() {
  const chart = byId('chart');
  chart.replaceChildren();
  const empty = byId('empty-chart');
  const note = byId('provider-note');
  empty.hidden = false;
  note.textContent = '';
  note.className = 'note provider-note';
  if (!currentStatus) {
    empty.textContent = statusError ? 'We couldn’t check the forecast updates. Please try again later.' : 'Loading the forecasts…';
    return;
  }
  if (!selectedSource) {
    empty.textContent = 'No forecasts are set up yet. We’ll start saving them once a source is connected.';
    return;
  }
  const health = sourceHealth(selectedSource);
  const state = sourceState(selectedSource);
  note.textContent = state + '.';
  if (health.last_error) {
    note.textContent = 'We couldn’t get the latest forecast. Any earlier forecasts are still saved.';
    note.className += ' health-error';
  }
  if (comparisonLoading) {
    empty.textContent = 'Loading the weather history…';
    return;
  }
  if (comparisonError) {
    empty.textContent = 'We couldn’t load the weather history. Please try again later.';
    return;
  }
  if (currentData?.unsupported_providers?.includes(selectedSource)) {
    note.textContent = 'This forecast feed doesn’t include rainfall amounts.';
    empty.textContent = 'Choose another forecast to compare rainfall. You can still use this source for temperature, humidity and wind.';
    return;
  }
  const rainfall = currentData?.metric === 'rain_in';
  const rainHistoryError = rainfall && sourceHealth('Rainfall history').last_error;
  if (rainHistoryError) {
    note.textContent += ' We couldn’t update the station’s rain history. Any earlier complete hours are kept.';
    note.className += ' health-error';
  }
  const result = sourceResult(selectedSource);
  const qualified = result?.rank != null || (rainfall && result?.sample_count > 0);
  const points = qualified
    ? (currentData?.chart || []).filter(p => p.forecasts[selectedSource] != null && p.actual != null)
      .map(p => ({valid_at: p.valid_at, actual: p.actual, forecast: p.forecasts[selectedSource]}))
    : (currentData?.provisional?.[selectedSource] || []).filter(p => p.forecast != null && p.actual != null);
  if (!points.length) {
    if (stationView && result?.available_hours && !health.last_error) {
      empty.textContent = 'The scores include earlier verified hours. This chart starts with forecasts saved for the Firestone town center. New points appear as those hours pass.';
      return;
    }
    empty.textContent = health.last_error
      ? 'We couldn’t get this forecast’s latest update. A comparison will appear when updates resume and we have station readings for the same hours.'
      : state === 'Waiting for first update'
        ? 'We’re still waiting for this source’s first forecast.'
        : rainfall
          ? currentData.observation_status === 'temperature_excluded'
            ? 'No rain hours passed the temperature check. See the rain scoring rules above.'
            : ['incomplete_history', 'hour_boundaries_unavailable'].includes(currentData.observation_status)
              ? 'The rain readings don’t establish a total for these hours yet. Rain near an hour boundary or missing readings can leave a gap. See Dashboard for the daily rainfall and reported rate.'
              : 'We’re saving hourly rain forecasts. Comparisons will appear after those hours pass and the station has a complete rain history.'
          : collectingMessage;
    return;
  }
  empty.hidden = true;
  if (qualified) {
    note.textContent += ' Compared using the same station hours.';
  } else if (result?.available_hours >= currentData.min_samples) {
    const overlap = (selectedSource === 'Open-Meteo Best Match' && sourceResult('NOAA HRRR')?.rank != null) ||
      (selectedSource === 'NOAA HRRR' && sourceResult('Open-Meteo Best Match')?.rank != null);
    note.textContent += ' Showing the latest ' + points.length + ' of ' + result.available_hours + ' matched hours. ';
    if (overlap) note.textContent += 'Best Match can use HRRR here, so only one appears in the rankings.';
    else if (currentData.is_comparable) note.textContent += 'This source is outside the group ranked on shared hours.';
    else note.textContent += 'A ranking needs at least ' + currentData.min_samples + ' shared hours from two eligible sources.';
  } else {
    note.textContent += ` Early results (provisional): ${points.length} matched ${points.length === 1 ? 'hour' : 'hours'}. Rankings need at least ${currentData.min_samples} of the same hours from two different forecast sources.`;
  }
  const W = 960, H = 300, left = 54, right = 16, top = 20, bottom = 42;
  const all = points.flatMap(p => [p.actual, p.forecast]);
  let min = Math.min(...all), max = Math.max(...all);
  const pad = Math.max((max - min) * 0.18, rainfall ? 0.01 : currentData.metric === 'humidity_pct' ? 5 : 2);
  min = rainfall ? Math.max(0, min - pad) : min - pad; max += pad;
  const start = points[0].valid_at, end = points[points.length - 1].valid_at;
  const x = p => start === end ? (left + W - right) / 2 : left + (p.valid_at - start) / (end - start) * (W - left - right);
  const y = v => top + (max - v) / (max - min) * (H - top - bottom);
  for (let i = 0; i <= 4; i++) {
    const py = top + i * (H - top - bottom) / 4;
    chart.append(svg('line', {x1:left,y1:py,x2:W-right,y2:py,stroke:'#d3cdbb','stroke-width':1}));
    chart.append(svg('text', {x:left-12,y:py+4,fill:'#486064','font-size':12,'text-anchor':'end'}, (max-(max-min)*i/4).toFixed(rainfall ? 3 : 1)));
  }
  const path = accessor => points.map((p,i) => (i && p.valid_at - points[i-1].valid_at <= 3600 ? 'L' : 'M')+x(p).toFixed(1)+','+y(accessor(p)).toFixed(1)).join(' ');
  if (points.length > 1) {
    chart.append(svg('path', {d:path(p => p.actual),fill:'none',stroke:'#17645b','stroke-width':2.6,'stroke-linejoin':'round'}));
    chart.append(svg('path', {d:path(p => p.forecast),fill:'none',stroke:'#99431d','stroke-width':2.4,'stroke-dasharray':'6 3','stroke-linejoin':'round'}));
  }
  points.forEach(p => {
    chart.append(svg('circle', {cx:x(p),cy:y(p.actual),r:3,fill:'#17645b'}));
    chart.append(svg('circle', {cx:x(p),cy:y(p.forecast),r:3,fill:'#99431d'}));
  });
  [...new Set([0, Math.floor((points.length-1)/2), points.length-1])].forEach(i => {
    chart.append(svg('text', {x:x(points[i]), y:H-12,fill:'#486064','font-size':12,'text-anchor':i===0?'start':i===points.length-1?'end':'middle'}, when(points[i].valid_at)));
  });
}
async function refresh() {
  if (areaView) return loadStatus();
  await Promise.all([loadStatus(), loadComparison()]);
}
if (!areaView) {
  byId('switch-time').hidden = false;
  byId('forecast-name').textContent = 'local';
  controls.forEach(id => byId(id).addEventListener('change', () => {
    if (id === 'metric') { byId('snapshot-metric').value = byId('metric').value; renderSnapshot(); }
    return loadComparison();
  }));
  byId('snapshot-metric').addEventListener('change', () => {
    byId('metric').value = byId('snapshot-metric').value;
    renderSnapshot();
    return loadComparison();
  });
  byId('source').addEventListener('change', e => { selectedSource = e.target.value; drawChart(); });
  ['ready-field','ready-lead'].forEach(id=>byId(id).addEventListener('change',renderReadiness));
  ['v2-field','v2-lead'].forEach(id=>byId(id).addEventListener('change',renderV2));
  ['local-metric', 'local-evaluation', 'local-horizon'].forEach(id => byId(id).addEventListener('change', renderLocalPredictions));
}

// Mountain time, including daylight saving transitions.
const zone = 'America/Denver';
const calendar = new Intl.DateTimeFormat('en-US', {
  timeZone: zone,
  month: 'numeric',
  day: 'numeric',
  year: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  hourCycle: 'h23',
});
function mountainParts(at) {
  const parts = Object.fromEntries(calendar.formatToParts(at * 1000).map((p) => [p.type, Number(p.value)]));
  return {
    date: [parts.year, parts.month, parts.day].join('-'),
    month: parts.month,
    hour: parts.hour + parts.minute / 60,
  };
}
const clockText = (at) =>
  new Date(at * 1000).toLocaleTimeString('en-US', {
    timeZone: zone,
    hour: 'numeric',
    minute: at % 3600 ? '2-digit' : undefined,
  });
const dateText = (at) =>
  new Date(at * 1000).toLocaleDateString('en-US', {
    timeZone: zone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
const rounded = (n) => (Number.isFinite(n) ? Number(n.toFixed(1)) : '—');
const outlookLifetime = 1200;
const isFresh = (at, now) => Number.isFinite(at) && at <= now + 180 && now - at <= outlookLifetime;
function observation(row) {
  return {
    at: row.observed_at,
    t: row.temperature_f,
    h: row.humidity_pct,
    w: row.wind_mph,
    rain: row.rain_rate_in_hr,
    recovered: row.recovered === true,
  };
}
function forecastHours(status, now) {
  if (areaView) {
    const hours = [];
    for (const row of status?.hours || []) {
      if (row.at <= now || row.at > now + 21600) continue;
      const model = row.model?.expires > now ? row.model : null;
      const nws = row.nws?.expires > now ? row.nws : null;
      if (!model && !nws) continue;
      const main = model || nws;
      hours.push({
        at: row.at, daylight: status.daylight?.[row.at], forecast: true, model: model ? 'Open-Meteo' : 'NWS',
        t: main.temperature_f, w: main.wind_mph, h: main.humidity_pct,
        nt: model ? nws?.temperature_f : null, nw: model ? nws?.wind_mph : null,
        outing: status.outings?.find(o => o.start === row.at && o.expires > now),
      });
    }
    return hours;
  }
  const model = status?.local_predictions;
  if (!model?.adaptive_enabled || !isFresh(model.last_issued_at, now)) return [];
  // Match by timestamp. Missing humidity must never shift wind to another hour.
  const hours = new Map();
  for (const [metric, name] of Object.entries({ temperature_f: 't', wind_mph: 'w', humidity_pct: 'h' })) {
    for (const row of model.future?.[metric] || []) {
      if (
        row.issued_at !== model.last_issued_at ||
        row.valid_at <= Math.max(now, row.issued_at) ||
        row.valid_at > row.issued_at + 21600
      )
        continue;
      if (!hours.has(row.valid_at)) hours.set(row.valid_at, { at: row.valid_at, daylight: status.daylight?.[row.valid_at], forecast: true });
      const point = hours.get(row.valid_at);
      point[name] = row.adaptive;
      point['n' + name] = row.nws;
      if (name === 't') point.tempMethod = row.selected_method;
      if (name === 'w') point.windMethod = row.selected_method;
    }
  }
  for (const row of status.outings || []) {
    if (hours.has(row.start) && row.expires >= now) hours.get(row.start).outing = row;
  }
  return [...hours.values()].sort((a, b) => a.at - b.at);
}
function fullReport(row, field) {
  const report = row?.[field];
  return row?.expected > 0 && report?.count === row.expected &&
    Number.isFinite(report.max) && report.max >= 0;
}
function outingIssue(row, gustLimit, dry) {
  if (Number.isFinite(gustLimit)) {
    if (!fullReport(row, 'gust_mph')) return 'Gust forecasts are incomplete.';
    if (rounded(row.gust_mph.max) >= gustLimit) {
      const names = Object.entries(row.gust_mph.models || {}).filter(([, n]) => n === row.gust_mph.max);
      return names.length ? names.map(([model]) => model).join(' and ') + ' gusts reach ' +
        rounded(row.gust_mph.max) + ' mph.' : 'Gusts reach your limit or higher.';
    }
  }
  if (dry) {
    if (!fullReport(row, 'rain_in') || !fullReport(row, 'precip_in'))
      return 'Precipitation forecasts are incomplete.';
    if (row.rain_in.max || row.precip_in.max) {
      const wet = [row.rain_in, row.precip_in].sort((a, b) => b.max - a.max)[0];
      const name = Object.keys(wet.models || {}).find(model => wet.models[model] === wet.max);
      return name ? name + ' expects ' + (wet.max < 0.001 ? '<0.001' : value(wet.max, 3)) +
        ' in of precipitation.' : 'At least one model expects precipitation.';
    }
  }
  return '';
}
function hourOutlook(p) {
  const row = p.outing;
  if (!row) return '';
  const parts = [];
  if (fullReport(row, 'gust_mph')) parts.push('peak gust forecast ' + rounded(row.gust_mph.max) + ' mph');
  if (fullReport(row, 'precip_in') && fullReport(row, 'rain_in')) {
    const amount = Math.max(row.precip_in.max, row.rain_in.max);
    parts.push(amount ? 'up to ' + (amount < 0.001 ? '<0.001' : value(amount, 3)) + ' in of precipitation'
      : 'no precipitation forecast');
  }
  return parts.length ? clockText(p.at) + ' to ' + clockText(p.at + 3600) + ' · ' + parts.join(' · ') : '';
}
function matchingHours(hours, minTemp, maxWind, gustLimit, dry, maxTemp = Infinity, daylight = false) {
  const complete = hours.filter((p) => [p.t, p.w, p.nt, p.nw].every(Number.isFinite));
  // Compare the tenths shown on the timeline, including at a threshold.
  const meets = (temp, wind) => rounded(temp) >= minTemp && rounded(temp) <= maxTemp && rounded(wind) < maxWind;
  const candidates = complete.filter((p) => meets(p.t, p.w) && meets(p.nt, p.nw));
  const issue = (p) => {
    const limits = [];
    if (daylight && p.daylight !== true)
      limits.push(p.daylight === false ? 'Outside daylight for some or all of the hour.' : 'Daylight estimate unavailable.');
    if (Number.isFinite(gustLimit)) limits.push(outingIssue(p.outing, gustLimit, false));
    if (dry) limits.push(outingIssue(p.outing, NaN, true));
    return limits.filter(Boolean).join(' ');
  };
  const explain = (p) => {
    if (!complete.includes(p)) return 'Missing temperature or wind forecast.';
    const reasons = [];
    const check = (name, t, w) => {
      if (Number.isFinite(t) && (rounded(t) < minTemp || rounded(t) > maxTemp)) reasons.push(name + ' ' + rounded(t) + '°F');
      if (Number.isFinite(w) && rounded(w) >= maxWind) reasons.push(name + ' wind ' + rounded(w) + ' mph');
    };
    check(areaView ? 'Open-Meteo' : 'Local', p.tempMethod === 'nws' ? NaN : p.t,
      p.windMethod === 'nws' ? NaN : p.w);
    check('NWS', p.nt, p.nw);
    return [...reasons, issue(p)].filter(Boolean).join(' · ');
  };
  return {
    complete,
    explain,
    matches: candidates.filter((p) => !issue(p)),
    blocked: candidates.find(issue),
    split: complete.find((p) => meets(p.t, p.w) !== meets(p.nt, p.nw)),
  };
}
function historyHours(history, latest) {
  if (!latest.at) return [];
  const hours = [];
  for (let i = 6; i > 0; i--) {
    const at = latest.at - i * 3600;
    const near = history
      .filter((p) => Math.abs(p.at - at) <= 720)
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
    hours.push(near || { at, missing: true });
  }
  return hours;
}
let upcoming = [],
  earlier = [],
  points = [],
  position = 0,
  lookingBack = false;
let days = new Map(),
  selectedDay = null,
  chosenSample = null;
function forecastNote(p) {
  const temp = Number.isFinite(p.nt) ? 'NWS expects ' + rounded(p.nt) + '°F' : '';
  const wind = Number.isFinite(p.nw) ? (temp ? '' : 'NWS expects ') + rounded(p.nw) + ' mph wind' : '';
  return (
    [temp, wind].filter(Boolean).join(' and ') +
    (temp || wind ? '. ' : '') +
    (p.windMethod === 'persistence'
      ? 'The local wind estimate holds the last reading steady.'
      : 'Local predictions are experimental.')
  );
}
function describe(p) {
  if (statusError && !p.at) return ['Weather update unavailable.', 'Retry the update or check back in a few minutes.'];
  if (areaView) {
    if (!p.at) return ['Waiting for a fresh forecast.', 'Check back shortly for the next available hour.'];
    const last = upcoming.filter(q => q.model === p.model && Number.isFinite(q.t)).at(-1);
    const delta = Number.isFinite(p.t) && last ? rounded(last.t - p.t) : 0;
    const title = Math.abs(delta) >= 1
      ? Math.abs(delta) + '°F ' + (delta > 0 ? 'warmer' : 'cooler') + ' by ' + clockText(last.at) + '.'
      : Number.isFinite(p.t) && p.t <= 32 ? 'At or below freezing.'
      : p.w >= 15 ? 'A breezy stretch.' : 'The outlook for ' + clockText(p.at) + '.';
    const note = [Number.isFinite(p.nt) ? rounded(p.nt) + '°F' : '',
      Number.isFinite(p.nw) ? rounded(p.nw) + ' mph winds' : ''].filter(Boolean);
    return [title, note.length ? 'For the same hour, NWS forecasts ' + note.join(' and ') + '.'
      : 'Only one forecast is available for this hour.'];
  }
  if (p.missing) return ['A gap in the record.', 'No nearby station reading was saved for this hour.'];
  if (p.forecast) {
    let title = 'The local outlook.';
    if (Math.abs(p.w - p.nw) >= 5) title = 'The wind is uncertain.';
    else if (Math.abs(p.t - p.nt) >= 4) title = 'The temperature is uncertain.';
    else if (Number.isFinite(p.t)) {
      const station = currentStatus?.latest?.temperature_f;
      const diff = Number.isFinite(station) ? p.t - station : NaN;
      title =
        p.t <= 32
          ? 'At or below freezing.'
          : Math.abs(diff) < 1
            ? 'Holding fairly steady.'
            : Number.isFinite(diff)
              ? rounded(Math.abs(diff)) +
                '°F ' +
                (diff > 0 ? 'warmer' : 'cooler') +
                ' than the station reading.'
              : 'The local outlook.';
    }
    return [title, forecastNote(p)];
  }
  if (!p.at) return ['Waiting for our station.', 'The weather will appear with the next reading.'];
  if (position < points.length - 1 && lookingBack)
    return [
      p.recovered ? 'From the station archive.' : 'Earlier at the station.',
      'Measured ' + when(p.at) + '. Explore History for other days.',
    ];
  if (!isFresh(p.at, Date.now() / 1000))
    return [
      'Last recorded conditions.',
      'The station reading is from ' + when(p.at) + '. See Station Health.',
    ];
  const prev = earlier.at(-1),
    change = Number.isFinite(prev?.t) && Number.isFinite(p.t) ? p.t - prev.t : null;
  const trend =
    change == null || Math.abs(change) < 0.1
      ? ''
      : 'About ' +
          rounded(Math.abs(change)) +
          '°F ' +
          (change > 0 ? 'warmer' : 'cooler') +
          ' than an hour ago.';
  const title =
    p.rain > 0
      ? 'Rain at the station.'
      : Math.abs(change) >= 1
        ? change > 0
          ? 'Warming up on the Front Range.'
          : 'Cooling off on the Front Range.'
        : change == null ? 'Current conditions.' : 'Temperature holding steady.';
  const wind = upcoming.filter((q) => Math.abs(q.w - q.nw) >= 5)
    .sort((a,b) => Math.abs(b.w-b.nw) - Math.abs(a.w-a.nw))[0];
  const end = upcoming.filter((q) => Number.isFinite(q.t)).at(-1);
  const ahead = wind
    ? 'At ' +
      clockText(wind.at) +
      ', our forecast calls for ' +
      rounded(wind.w) +
      ' mph winds. NWS expects ' +
      rounded(wind.nw) +
      ' mph.'
    : end
      ? 'The local forecast puts us at ' + rounded(end.t) + '°F by ' + clockText(end.at) + '.'
      : 'Waiting for a fresh local forecast.';
  return [title, [trend, ahead].filter(Boolean).join(' ')];
}
function selectPoint(index) {
  position = Math.max(0, Math.min(points.length - 1, index));
  const p = points[position];
  if (!p) return;
  byId('scrub').value = position;
  byId('scrub').setAttribute(
    'aria-valuetext',
    p.at ? when(p.at) + ' · ' + (p.missing ? 'No reading' : rounded(p.t) + '°F') : 'Waiting',
  );
  byId('prev').disabled = position === 0;
  byId('next').disabled = position === points.length - 1;
  Array.from(byId('stops').children).forEach(
    (s, i) => (s.className = i === position ? 'stop active' : 'stop'),
  );
  byId('reading-source').textContent = areaView ? (p.model || 'Area') + ' forecast'
    : p.forecast ? 'Experimental local forecast' : p.missing ? 'Gap' : currentStatus?.mode === 'demo' ? 'Demo'
    : p.at && p.at !== currentStatus?.latest?.observed_at ? 'Ecowitt archive' : 'Ecowitt station';
  byId('when').textContent = p.at ? when(p.at) : 'Mountain time';
  const atStation = !areaView && !p.forecast && !p.missing && p.at === currentStatus?.latest?.observed_at;
  if (!areaView) byId('station-summary').hidden = !currentStatus?.latest || atStation;
  const gust = atStation ? currentStatus?.conditions?.gust_mph : null;
  byId('live-gust').hidden = !Number.isFinite(gust);
  byId('live-gust').textContent = Number.isFinite(gust) ? rounded(gust) + ' mph gust' : '';
  byId('deg').textContent = rounded(p.t);
  byId('wind').textContent = rounded(p.w) + ' mph wind';
  byId('rh').textContent = value(p.h, 0) + '% humidity';
  const [title, note] = describe(p);
  byId('story').textContent = title;
  byId('note').textContent = note;
  byId('hour-outlook').textContent = hourOutlook(p);
  scheduleLandscape();
}
function renderTrack(at) {
  const latest = observation(currentStatus?.latest || {});
  points = areaView ? (upcoming.length ? upcoming : [{}]) : lookingBack ? [...earlier, latest] : [latest, ...upcoming];
  const n = points.length - 1;
  byId('scrub').max = n;
  byId('scrub').disabled = !n;
  byId('switch-time').textContent = lookingBack ? 'See forecast' : 'Earlier readings';
  byId('switch-time').disabled = !earlier.some((p) => !p.missing);
  byId('hours').textContent = lookingBack ? 'The past six hours' : 'The next six hours';
  byId('hint').textContent = areaView ? (n ? 'Slide to explore the forecast' : '') : lookingBack
    ? 'Slide to explore station readings'
    : n
      ? 'Slide through the experimental forecast'
      : 'Waiting for fresh predictions';
  const stops = byId('stops');
  stops.replaceChildren();
  const temps = points.map((p) => p.t).filter(Number.isFinite);
  const low = Math.min(...temps),
    high = Math.max(...temps);
  let path = '',
    last = null;
  points.forEach((p, i) => {
    const x = n ? i / n : 0.5;
    const valid = Number.isFinite(p.t);
    const y = valid ? 39 + (37 * (high - p.t)) / Math.max(5, high - low) : 57;
    const stop = elt('div', null, 'stop');
    stop.setAttribute('aria-hidden', 'true');
    stop.style.left = x * 100 + '%';
    const temp = elt('span', valid ? rounded(p.t) + '°' : '—'),
      dot = elt('i');
    temp.style.top = dot.style.top = y + 'px';
    if (!valid) dot.hidden = true;
    stop.append(
      temp,
      dot,
      elt(
        'b',
        p === latest
          ? 'Station'
          : !p.at ? '' : clockText(p.at)
              .replace(/ (AM|PM)/, '$1')
              .toLowerCase(),
      ),
    );
    stops.append(stop);
    if (valid) path += (last && p.at - last.at <= 5100 ? ' L' : ' M') + 600 * x + ' ' + y;
    last = valid ? p : null;
  });
  byId('thread').setAttribute('d', path);
  const pick = points.findIndex((p) => p.at === at);
  selectPoint(pick >= 0 ? pick : lookingBack ? n : 0);
}
const presets = { walk: ['50°F', '15 mph'], ride: ['45°F', '10 mph'], garden: ['40°F', '20 mph'] };
function loadActivity() {
  const key = byId('activity').value;
  let pair = presets[key] || presets.walk;
  try {
    const saved = JSON.parse(localStorage.getItem('barefoot-' + key));
    if (
      Array.isArray(saved) &&
      (saved.length === 2 || ([4, 6].includes(saved.length) && typeof saved[3] === 'boolean')) &&
      (saved.length !== 6 || (typeof saved[5] === 'boolean' &&
        Array.from(byId('max-temp').options).some(o => o.value === saved[4]))) &&
      saved.slice(0, 3).every((v, i) => Array.from(byId(['temp', 'limit', 'gust'][i]).options).some((o) => o.value === v))
    )
      pair = saved;
  } catch {}
  [byId('temp').value, byId('limit').value] = pair;
  byId('gust').value = pair[2] || '';
  byId('dry').checked = pair[3] || false;
  byId('max-temp').value = pair[4] ?? (key === 'walk' ? '85°F' : '80°F');
  byId('daylight').checked = pair[5] || false;
  renderPlan();
}
function renderPlan() {
  const min = parseInt(byId('temp').value),
    limit = parseInt(byId('limit').value);
  const available = statusError ? [] : forecastHours(currentStatus, Date.now() / 1000);
  const gust = parseInt(byId('gust').value), dry = byId('dry').checked;
  const max = parseInt(byId('max-temp').value) || Infinity;
  if (min >= max) {
    byId('fit').textContent = 'Choose a wider temperature range.';
    byId('reason').textContent = 'The maximum must be higher than the minimum.';
    byId('outlook').textContent = '';
    byId('skips').hidden = byId('compare').hidden = true;
    byId('excluded').replaceChildren();
    return;
  }
  const { complete, matches, split, blocked, explain } =
    matchingHours(available, min, limit, gust, dry, max, byId('daylight').checked);
  const excluded = byId('excluded');
  excluded.replaceChildren();
  for (const point of available) {
    const why = explain(point);
    if (why) excluded.append(elt('li', clockText(point.at) + ' · ' + why));
  }
  byId('skips').hidden = !excluded.children.length;
  byId('outlook').textContent = '';
  const link = byId('compare');
  link.hidden = !complete.length;
  if (!complete.length) {
    byId('fit').textContent = 'Waiting for fresh forecasts.';
    byId('reason').textContent = 'We need temperature and wind from both forecasts for the same hour.';
    return;
  }
  const today = mountainParts(Date.now() / 1000).date;
  const mark = (p) => clockText(p.at) + (mountainParts(p.at).date !== today ? ' tomorrow' : '');
  // Only summarize runs of consecutive matching hours. Never bridge a gap.
  const groups = [];
  for (const p of matches) {
    const group = groups.at(-1);
    if (group && p.at === group.at(-1).at + 3600 &&
        mountainParts(p.at).date === mountainParts(group[0].at).date) group.push(p);
    else groups.push([p]);
  }
  const labels = groups.map(group => group.length === 1 ? mark(group[0]) :
    clockText(group[0].at) + (group.length === 2 ? ' and ' : ' through ') + mark(group.at(-1)));
  byId('fit').textContent = labels.length
    ? new Intl.ListFormat('en-US').format(labels)
    : 'No shared match in the available hours.';
  const p = matches[0] || blocked || split || complete[0];
  byId('outlook').textContent = hourOutlook(p);
  const usesOnlyNws = hour => hour.tempMethod === 'nws' && hour.windMethod === 'nws';
  const conditions = (hour) => {
    if (usesOnlyNws(hour)) return 'The local forecast uses NWS for both temperature and wind here. Expect ' +
      rounded(hour.t) + '°F and ' + rounded(hour.w) + ' mph.';
    const note = hour.tempMethod === 'nws' ? ' The local temperature uses NWS.' :
      hour.windMethod === 'nws' ? ' The local wind estimate uses NWS.' : '';
    return (areaView ? 'Open-Meteo ' : 'Local forecast ') + rounded(hour.t) + '°F and ' + rounded(hour.w) +
      ' mph. NWS ' + rounded(hour.nt) + '°F and ' + rounded(hour.nw) + ' mph.' + note;
  };
  const reasons = [];
  if (matches.length) reasons.push((usesOnlyNws(p) ? 'Your limits fit at ' : 'Both fit at ') +
    mark(p) + '. ' + conditions(p));
  if (blocked) reasons.push('Why skip ' + mark(blocked) + '? ' + explain(blocked));
  else if (split) reasons.push('Only one forecast fits the temperature and wind limits at ' +
    mark(split) + '. ' + conditions(split));
  if (!reasons.length) reasons.push('Outside your limits at ' + mark(p) + '. ' + conditions(p));
  byId('reason').textContent = reasons.join(' ');
  link.textContent = 'Explore ' + mark(p) + ' ↑';
  link.onclick = () => {
    const current = forecastHours(currentStatus, Date.now() / 1000).find(hour => hour.at === p.at);
    if (statusError || !current || current.outing !== p.outing) {
      renderOutlook();
      return;
    }
    lookingBack = false;
    renderTrack(p.at);
    byId('scrub').focus({ preventScroll: true });
    window.scrollTo({
      top: 0,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  };
}

function journalDays(history) {
  const result = new Map();
  for (const p of history) {
    const { date, hour } = mountainParts(p.at);
    if (!result.has(date)) result.set(date, []);
    result.get(date).push({ ...p, hour: Math.floor(hour) });
  }
  return result;
}
function showDay() {
  const dates = [...days.keys()];
  const day = selectedDay || dates.at(-1);
  const rows = days.get(day) || [];
  const index = dates.indexOf(day);
  byId('older').disabled = index <= 0;
  byId('newer').disabled = index < 0 || index === dates.length - 1;
  byId('day').value = day || '';
  byId('day').disabled = !rows.length;
  const bars = byId('bars');
  bars.replaceChildren();
  const readings = rows.filter((p) => Number.isFinite(p.t));
  const stamps = new Map(readings.map((p) => [p.hour, p]));
  const recovered = rows.filter(p => p.recovered).length;
  const missing = [];
  for (let i = 1; i < rows.length; i++) {
    const start = Math.floor(rows[i - 1].at / 900) + 1;
    const end = Math.floor(rows[i].at / 900);
    for (let slot = start; slot < end; slot++) missing.push(slot * 900);
  }
  const gapNote = missing.length === 1
    ? 'No reading for the 15 minutes starting at ' + clockText(missing[0]) + '. '
    : missing.length ? missing.length + ' missing quarter hours between readings. ' : '';
  byId('coverage').textContent = rows.length
    ? `${rows.length} ${rows.length === 1 ? 'reading' : 'readings'} · ${stamps.size} ${stamps.size === 1 ? 'hour' : 'hours'} with temperature. ` +
      (recovered ? `${recovered} recovered from station history. ` : '') + gapNote +
      'Select a bar for the last reading in that hour. Blank hours have no temperature reading.'
    : '';
  byId('sample').textContent = '';
  if (!readings.length) {
    byId('entry').textContent = 'No temperature readings available.';
    return;
  }
  const high = readings.reduce((a, b) => (a.t > b.t ? a : b));
  const low = readings.reduce((a, b) => (a.t < b.t ? a : b));
  const windy = rows.filter(p => Number.isFinite(p.w)).sort((a,b) => b.w - a.w)[0];
  const range = low.t === high.t ? `We recorded ${rounded(low.t)}°F.` :
    `The lowest reading was ${rounded(low.t)}°F at ${clockText(low.at)} and the highest was ${rounded(high.t)}°F at ${clockText(high.at)}.`;
  const windNote = windy && windy.w > 0 ? ` The strongest wind we measured was ${rounded(windy.w)} mph at ${clockText(windy.at)}.` : '';
  byId('entry').textContent = range + windNote;
  function inspect(p) {
    chosenSample = p.at;
    Array.from(bars.children).forEach((bar, i) => {
      if (!bar.disabled) bar.setAttribute('aria-pressed', String(i === p.hour));
    });
    byId('sample').textContent =
      clockText(p.at) +
      ' · ' +
      rounded(p.t) +
      '°F · ' +
      rounded(p.w) +
      ' mph wind · ' +
      value(p.h, 0) +
      '% humidity' + (p.recovered ? ' · Recovered from station history' : '');
  }
  for (let i = 0; i < 24; i++) {
    const p = stamps.get(i);
    const bar = elt('button');
    bar.disabled = !p;
    if (p) {
      bar.style.setProperty('--height', 15 + (80 * (p.t - low.t)) / Math.max(1, high.t - low.t) + '%');
      bar.title = clockText(p.at) + ' · ' + rounded(p.t) + '°F' + (p.recovered ? ' · Recovered' : '');
      bar.setAttribute('aria-label', bar.title);
      bar.onclick = () => inspect(p);
    } else bar.setAttribute('aria-label', 'No temperature reading');
    bars.append(bar);
  }
  inspect([...stamps.values()].find((p) => p.at === chosenSample) || readings.at(-1));
}
let checkedHour = null, revealed = false;
function renderCheck() {
  const metric = byId('check-metric').value || 'temperature_f';
  const range = byId('check-range').value || '0-1';
  const rows = currentStatus?.local_predictions?.accuracy?.recorded?.[metric]?.[range]?.recent || [];
  const select = byId('check-hour'), button = byId('reveal'), plot = byId('comparison-plot');
  const row = rows.find(r => r.target === checkedHour) || rows[0];
  if (row?.target !== checkedHour) {
    revealed = false;
    checkedHour = null;
  }
  select.replaceChildren();
  for (const r of rows) {
    const option = elt('option', when(r.target));
    option.value = String(r.target);
    select.append(option);
  }
  select.hidden = button.hidden = !row;
  button.textContent = revealed ? 'Hide the reading' : 'Reveal the reading';
  button.setAttribute('aria-expanded', String(revealed));
  plot.replaceChildren();
  if (!row) {
    byId('check-caption').textContent = 'Waiting for a saved forecast and station reading in this range.';
    return;
  }
  select.value = String(row.target);
  byId('check-caption').textContent = 'Saved ' + when(row.issued) +
    '. Which forecast came closest? “Last reading” assumes conditions stayed the same.';
  const unit = { temperature_f: '°F', dew_point_f: '°F', wind_mph: ' mph', humidity_pct: '%' }[metric];
  const errorUnit = metric === 'humidity_pct' ? ' percentage points' : unit;
  const forecasts = [['Adaptive', row.adaptive], ['NWS', row.nws], ['Last reading', row.persistence]];
  const values = forecasts.map(([,v]) => v);
  if (revealed) values.push(row.actual);
  const low = Math.min(...values), high = Math.max(...values);
  const percent = v => (high === low ? 50 : 5 + 90 * (v - low) / (high - low)) + '%';
  plot.append(elt('p', revealed ? 'Station ' + when(row.observed) + ' · ' + value(row.actual) + unit
    : 'Forecast for ' + clockText(row.target), 'plot-title'));
  for (const [name, v] of forecasts) {
    const label = elt('p', name + ' · ' + value(v) + unit, 'plot-label');
    if (revealed) {
      const error = Math.round(Math.abs(row.actual - v) * 1000) / 1000;
      const miss = error === 0 ? 'Exact' : 'Off by ' + (error < 0.1 ? '<0.1' : value(error)) + errorUnit;
      label.append(elt('span', miss));
    }
    const line = elt('div', null, 'plot-line');
    line.setAttribute('aria-hidden', 'true');
    const dot = elt('i');
    dot.style.left = percent(v);
    line.append(dot);
    if (revealed) {
      const mark = elt('b');
      mark.style.left = percent(row.actual);
      line.append(mark);
    }
    plot.append(label, line);
  }
  plot.append(elt('p', revealed ? 'Dots show forecasts. The orange mark is the station reading.' :
    'Each dot marks a forecast. Higher values sit farther right.', 'fine'));
}
let outlookTimer;
function renderOutlook() {
  const now = Date.now() / 1000;
  if (!areaView) renderLocalPredictions();
  upcoming = statusError ? [] : forecastHours(currentStatus, now);
  const active = points[position];
  const preserve = active?.forecast || (lookingBack && position < points.length - 1);
  renderTrack(preserve ? active.at : null);
  renderPlan();
  // A forecast may expire before the next network refresh. Retire it locally,
  // including while a request is in flight, without polling the feeds again.
  clearTimeout(outlookTimer);
  if (areaView) {
    if (!statusError) byId('status-label').textContent = upcoming.length ? 'Area forecast' : 'Forecast unavailable';
    const deadlines = (currentStatus?.hours || []).flatMap(h => [h.at, h.model?.expires, h.nws?.expires])
      .concat(upcoming.map(p => p.outing?.expires)).filter(t => t > now);
    if (deadlines.length) outlookTimer = setTimeout(renderOutlook, Math.max(1, Math.min(...deadlines) * 1000 - Date.now() + 1));
    return;
  }
  const model = currentStatus?.local_predictions;
  if (!isFresh(model?.last_issued_at, now)) return;
  const deadlines = [model.last_issued_at + outlookLifetime];
  for (const rows of Object.values(model.future || {})) {
    for (const row of rows) if (row.valid_at > now) deadlines.push(row.valid_at);
  }
  for (const p of upcoming) if (p.outing) deadlines.push(p.outing.expires);
  outlookTimer = setTimeout(renderOutlook, Math.max(1, Math.min(...deadlines) * 1000 - Date.now() + 1));
}
function renderAlmanac() {
  const history = (currentStatus?.history || []).map(observation);
  const latest = observation(currentStatus?.latest || {});
  byId('read-time').textContent = latest.at ? when(latest.at) + ' MT' : 'Waiting for readings';
  earlier = historyHours(history, latest);
  if (!earlier.some((p) => !p.missing)) lookingBack = false;
  renderOutlook();
  days = journalDays(history);
  if (!days.has(selectedDay)) selectedDay = null;
  const select = byId('day');
  select.replaceChildren();
  for (const [key, rows] of [...days].reverse()) {
    const option = elt('option', dateText(rows[0].at));
    option.value = key;
    select.append(option);
  }
  showDay();
  renderCheck();
  updateViews();
}
function moveDay(delta) {
  const keys = [...days.keys()];
  selectedDay = keys[keys.indexOf(selectedDay || keys.at(-1)) + delta] || null;
  showDay();
}
let frame;

// Observatory views share one public, numeric snapshot and Mountain civil dates.
const units = {
  temperature_f: ['Temperature', '°F'], dew_point_f: ['Dew point', '°F'],
  humidity_pct: ['Humidity', '%'], wind_mph: ['Wind speed', 'mph'], gust_mph: ['Gusts', 'mph'],
  pressure_hpa: ['Relative pressure', 'hPa'], solar_wm2: ['Solar radiation', 'W/m²'],
  uv_index: ['UV index', 'index'], rain_daily_in: ['Rain today', 'in'], rain_rate_in_hr: ['Rain rate', 'in/hr'],
  wind_direction_deg: ['Wind direction', '°'], feels_like_f: ['Feels like', '°F'],
};
const HOUR = 3600;
const dayFormat = new Intl.DateTimeFormat('sv-SE', {timeZone: zone, year:'numeric', month:'2-digit', day:'2-digit'});
const dayKey = t => dayFormat.format(t * 1000);
const daysOf = rows => {
  const groups = new Map();
  for (const row of rows) {
    const key = dayKey(row.at);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups;
};
const extent = numbers => {
  const v = numbers.filter(Number.isFinite);
  return v.length ? [Math.min(...v), Math.max(...v)] : [];
};
const signed = n => Number.isFinite(n) ? (n > 0 ? '+' : '') + value(n) : '—';
const nowSeconds = () => Math.floor(Date.now() / 1000);
function reportTable(parent, caption, columns, rows) {
  const frame = elt('div', null, 'table-scroll');
  const table = elt('table', null, 'report');
  const head = table.createTHead().insertRow();
  for (const label of columns) head.append(elt('th', label));
  table.setAttribute('aria-label', caption);
  const body = table.createTBody();
  for (const cells of rows) {
    const tr = body.insertRow();
    cells.forEach((item, i) => {
      const cell = elt(i ? 'td' : 'th');
      if (!i) cell.scope = 'row';
      else cell.dataset.label = columns[i];
      cell.append(item);
      tr.append(cell);
    });
  }
  frame.append(table);
  parent.append(frame);
}

function displayDashboard(extra) {
  const now = nowSeconds();
  const alert = extra?.alerts;
  const active = (alert?.events || []).filter(([, end]) => end > now);
  const checked = alert?.checked;
  const stale = statusError || alert?.failed || !isFresh(checked, now);
  byId('bulletin').classList.toggle('warning', !!active.length);
  const message = active.map(([event, end]) => event + ' until ' + when(end)).join(' · ');
  byId('alerts').textContent = (stale ? 'Update unavailable. Check NWS directly. ' : '') +
    (message || (stale ? '' : 'None reported for Firestone')) +
    (checked ? ' · Last checked ' + when(checked) + ' MT' : '');
  const strip = byId('daylight-summary');
  strip.replaceChildren();
  const staleObservation = !isFresh(currentStatus?.latest?.observed_at, now);
  byId('read-time').classList.toggle('outdated', staleObservation);
  if (currentStatus?.latest && staleObservation) byId('read-time').textContent = 'Stale · '+when(currentStatus.latest.observed_at)+' MT';
  const today = dayKey(now);
  const temps = (extra?.today || []).filter(([at]) => dayKey(at) === today).map(([,temp])=>temp);
  const [low, high] = extent(temps);
  if (low != null) strip.append(elt('span', `Today · High ${value(high)}° / Low ${value(low)}°`));
  for (const [time, rises] of extra?.sun || []) {
    if (dayKey(time) === today) strip.append(elt('span', (rises ? 'Sunrise ≈ ' : 'Sunset ≈ ') + clockText(time)));
  }
  const daily = byId('daily');
  const expanded = daily.querySelector('details')?.open;
  daily.replaceChildren();
  const nws = extra?.forecasts.find(m => m.name === 'NWS');
  const rows = (nws?.points || []).filter(([t,saved,temp]) => t > now && now-saved <= 8*HOUR && Number.isFinite(temp))
    .map(([at,saved,t,,,wind]) => ({at,saved,t,wind}));
  byId('nws-asof').textContent = 'NWS · Firestone hourly forecast' +
    (rows.length ? ' · Saved ' + when(rows[0].saved) : '') +
    (nws?.failed || statusError ? ' · Update failed' : '');
  if (!rows.length) {
    daily.append(elt('p', 'No recent NWS hourly forecast is available.', 'guide'));
    return;
  }
  const [min,max] = extent(rows.map(r => r.t));
  const outlook = elt('details',null,'official-hours');
  outlook.append(elt('summary','Hourly NWS outlook · Next 24 hours'));
  const hourly = rows.filter(r=>r.at<=now+24*HOUR).map(r=>[when(r.at),value(r.t),value(r.wind),when(r.saved)]);
  if (hourly.length) reportTable(outlook,'Hourly NWS forecast',['Valid · MT','Temperature °F','Wind mph','Saved · MT'],hourly);
  for (const [date, group] of [...daysOf(rows)].slice(0,7)) {
    const [lo,hi] = extent(group.map(r => r.t));
    const wind = Math.max(...group.map(r => r.wind).filter(Number.isFinite));
    const line = elt('div', null, 'day-line');
    const band = svg('svg', {viewBox:'0 0 200 10', 'aria-hidden':true});
    const scale = x => 5 + 190*(x-min)/Math.max(1,max-min);
    band.append(svg('line',{x1:5,x2:195,y1:5,y2:5,stroke:'#d9dacb','stroke-width':3}),
      svg('line',{x1:scale(lo),x2:scale(hi),y1:5,y2:5,stroke:'#237365','stroke-linecap':'round','stroke-width':6}),
      svg('circle',{cx:scale(hi),cy:5,r:4,fill:'#b4491c'}));
    line.append(elt('b', date === today ? 'Rest of today' : dateText(group[0].at)),
      elt('span', Math.round(lo)+'°'), band, elt('strong', Math.round(hi)+'°'),
      elt('span', Number.isFinite(wind) ? 'Wind to '+rounded(wind)+' mph' : 'Wind —'), elt('small', group.length+' hr'));
    daily.append(line);
  }
  daily.append(elt('p','Low and high in °F across available future hours. Short days show partial ranges.','guide'));
  if (hourly.length) {
    outlook.open = !!expanded;
    daily.append(outlook);
  }
}

const seriesStyle = [
  ['#095951',''], ['#b05219',''], ['#554796',''], ['#007287',''], ['#924865',''], ['#596c1d',''],
  ['#194f94','9 4'], ['#834281','7 3 2 3'], ['#526122','4 3'], ['#93551c','12 4'],
  ['#35737a','10 3 2 3'], ['#a92a42','2 4'],
];
const enabled = new Set(['Ecowitt','Erie Municipal','NWS','Barefoot']);
const nearest = (list, time) => list.reduce((a,b) =>
  !a || Math.abs(b.at-time) < Math.abs(a.at-time) ? b : a, null);
function sourceLines(metric) {
  const extra = currentStatus.observatory;
  const idx = extra?.fields.indexOf(metric) ?? -1;
  const local = currentStatus.local_predictions;
  const bare = (local?.saved_series?.[metric] || []).map(([at,saved,v])=>({at,saved,v}));
  const health = source => currentStatus.sources.find(s => s.source === source)?.last_error;
  const list = [{name:'Ecowitt', kind:'Station observation', failed:health('Weather station'),
    points:(currentStatus.history || []).map(r => ({at:r.observed_at, v:r[metric], recovered:r.recovered}))}];
  for (const row of [...extra?.stations || [], ...extra?.forecasts || []]) {
    const kind = row.network ? row.network + ' observation' : row.name === 'NWS' ? 'Official forecast' : 'Model forecast';
    list.push({name:row.name, kind, failed:row.failed, forecast:!row.network,
      points:row.points.map(p => ({at:p[0], saved:p[1], v:idx < 0 ? null : p[idx+2]}))});
  }
  list.push({name:'Barefoot',kind:'Experimental prediction',forecast:true,failed:health('Local predictions'),points:bare});
  return list.map((s,i) => ({...s,color:seriesStyle[i][0], dash:seriesStyle[i][1],
    points:s.points.filter(p => Number.isFinite(p.v)).sort((a,b) => a.at-b.at)}));
}

function legendItem(s) {
  const mark = svg('svg',{width:26,height:12,'aria-hidden':true});
  mark.append(svg('line',{x1:0,x2:26,y1:6,y2:6,stroke:s.color,'stroke-width':3,'stroke-dasharray':s.dash || 'none'}));
  const name = elt('span',null,'name');
  name.append(mark, s.name);
  return name;
}
let sourcesExpanded;
function sourceControls(lines) {
  const group = elt('details',null,'legends');
  group.open = sourcesExpanded ?? (window.innerWidth > 760);
  group.append(elt('summary', 'Choose sources · '+lines.filter(s=>enabled.has(s.name)).length+' selected'));
  group.addEventListener('toggle',()=>{ if (group.isConnected) sourcesExpanded = group.open; });
  for (const forecast of [false,true]) {
    const set = elt('fieldset');
    set.append(elt('legend',forecast ? 'Forecasts & predictions' : 'Station observations'));
    for (const s of lines.filter(s => !!s.forecast === forecast)) {
      const label = elt('label');
      const input = elt('input');
      input.type = 'checkbox';
      input.checked = enabled.has(s.name);
      input.addEventListener('change', () => {
        input.checked ? enabled.add(s.name) : enabled.delete(s.name);
        renderExplorer('comparison');
        byId('comparison-body').querySelectorAll('input')[lines.indexOf(s)].focus({preventScroll:true});
      });
      label.append(input, legendItem(s));
      set.append(label);
    }
    group.append(set);
  }
  return group;
}

function currentComparison(lines, metric) {
  const section = byId('current-comparison');
  const [title, unit] = units[metric];
  section.replaceChildren(elt('h2','Current comparison · '+title));
  const now = nowSeconds();

  const data = lines.filter(s => enabled.has(s.name)).map(s => {
    const p = s.forecast ? nearest(s.points,now) : s.points.at(-1);
    const item = s.forecast && p && Math.abs(p.at-now) > HOUR ? null : p;
    const paired = item && nearest(lines[0].points, item.at);
    const match = paired && Math.abs(paired.at-item.at) <= 1200;
    const limit = s.name === 'Ecowitt' || s.name === 'Barefoot' ? 1200 : s.forecast ? 8*HOUR : 2*HOUR;
    const age = now - (item?.saved ?? item?.at);
    const state = !item ? 'Unavailable' : age > limit ? 'Stale' : 'Recent';
    return [legendItem(s),s.kind, item ? when(item.at) : '—',value(item?.v),
      !item ? '—' : s === lines[0] ? 'Reference' : match ? signed(item.v-paired.v) : 'Unpaired',
      match && s !== lines[0] ? value(paired.v)+' · '+when(paired.at) : '—',
      [state, s.failed ? 'Update failed' : '', item?.saved ? 'Saved '+when(item.saved) : '',
        item?.recovered ? 'Recovered' : ''].filter(Boolean).join(' · ')];
  });
  if (!data.length) return;
  section.append(elt('p','Latest observations and nearest forecast hour (within 1 hour). Each difference uses the nearest Ecowitt sample, even when its line is hidden. Forecast freshness uses capture time.','guide'));
  reportTable(section,'Current comparison',['Source','Type','Observed / valid · MT',unit,unit==='%' ? 'Δ in points' : 'Δ vs station','Paired Ecowitt · MT','Freshness'],data);
}

function selectRange(key) {
  const comparing = key === 'comparison';
  const from = byId(key+'-from'), to = byId(key+'-to');
  const range = byId(key+'-range').value;
  const hour = Math.floor(currentStatus.published_at / HOUR) * HOUR;
  const step = comparing ? HOUR : 900;
  const bound = Math.floor(currentStatus.published_at / step) * step;
  const stop = comparing ? hour + 6*HOUR : bound;
  const lower = bound - 30*24*HOUR + step;
  const upper = comparing ? hour + 8*24*HOUR : bound;
  from.min = to.min = dayKey(lower);
  from.max = to.max = dayKey(upper);
  let start = stop - Number(range)*24*HOUR + step;
  if (range !== 'custom') {
    from.value = dayKey(start);
    to.value = dayKey(stop);
    return {start,stop,step};
  }
  if (!from.value || !to.value || from.value > to.value || !from.validity.valid || !to.validity.valid) return null;
  // Search in absolute time so spring and autumn days have the right number of samples.
  start = lower;
  let end = upper;
  while (start <= end && dayKey(start) < from.value) start += step;
  while (end >= start && dayKey(end) > to.value) end -= step;
  return start > end ? null : {start,stop:end,step};
}

function sampleLine(source, range, comparing) {
  const map = new Map();
  const {start,stop,step} = range;
  for (const p of source.points) {
    const t = (comparing ? Math.round : Math.floor)(p.at/step)*step;
    const old = map.get(t);
    if (t < start || t > stop || (comparing && Math.abs(t-p.at)>1200)) continue;
    if (!old || Math.abs(t-p.at)<Math.abs(t-old.at)) map.set(t,p);
  }
  return map;
}

function graph(host, label, lines, timestamps, diff, options = {}) {
  host.append(elt('h2',label));
  const nums = lines.flatMap(s => s.values.map(p => diff ? p?.delta : p?.v)).filter(Number.isFinite);
  if (!nums.length) {
    host.append(elt('p',diff ? 'No observations close enough to pair with Ecowitt in this interval.' :
      'No samples for this selection. Try another date, measurement or source.', 'empty-data'));
    return null;
  }
  const w = Math.max(270,host.clientWidth), h = diff ? 152 : 225;
  const x = i => 54 + (w-70)*i/Math.max(1,timestamps.length-1);
  const plot = svg('svg',{class:'series',viewBox:`0 0 ${w} ${h}`,role:'img','aria-label':label+'. Use the time slider to read values.'});
  const low = nums.reduce((a,b)=>Math.min(a,b)), high = nums.reduce((a,b)=>Math.max(a,b));
  const base = options.positive && !diff;
  const half = base ? Math.max(0.1,high*0.53) : Math.max(1,Math.ceil((diff ? Math.max(-low,high) : (high-low)/2)*1.05));
  const center = diff ? 0 : base ? half : (low+high)/2;
  const y = v => 12 + (h-43)*(center+half-v)/(2*half);
  for (let j=-2;j<=2;j++) {
    const n = center + j*half/2;
    plot.append(svg('line',{x1:x(0),x2:w-16,y1:y(n),y2:y(n),stroke:diff && j===0?'#526663':'#cdd1c3'}),
      svg('text',{x:44,y:y(n)+4,'text-anchor':'end'},rounded(n)));
  }
  const duration = timestamps.at(-1) - timestamps[0];
  const ticks = Math.min(timestamps.length, Math.max(2,Math.floor(w/109)),
    duration >= 86400 ? 1+Math.floor(duration/86400) : Infinity);
  for (let j=0;j<ticks;j++) {
    const i = Math.round(j*(timestamps.length-1)/Math.max(1,ticks-1));
    const at = timestamps[i];
    plot.append(svg('text',{x:x(i),y:h-8,'text-anchor':!j?'start':j===ticks-1?'end':'middle'},
      options.tick ? options.tick(i) : timestamps.at(-1)-timestamps[0] >= 86400 ? dayKey(at).slice(5).replace('-','/') : clockText(at)));
  }
  const cursor = svg('line',{x1:0,x2:0,y1:6,y2:h-27,stroke:'#566461','stroke-dasharray':'2 2'});
  if (options.band) {
    for (let i=1;i<timestamps.length;i++) {
      const a = options.band[i-1], b = options.band[i];
      if (Number.isFinite(a.p10) && Number.isFinite(b.p10))
        plot.append(svg('polygon',{points:[[i-1,a.p10],[i,b.p10],[i,b.p90],[i-1,a.p90]]
          .map(([j,n])=>x(j)+','+y(n)).join(' '), fill:'#c6dcd2'}));
    }
  }
  const markers = [];
  for (const s of [...lines].reverse()) {
    const vs = s.values.map(p => diff ? p?.delta : p?.v);
    let d = '';
    vs.forEach((n,i) => {
      if (!Number.isFinite(n)) return;
      const first = !Number.isFinite(vs[i-1]);
      d += (first || options.pointsOnly?'M':'L') + x(i).toFixed(2) + ' ' + y(n).toFixed(2);
      if (options.pointsOnly || (first && !Number.isFinite(vs[i+1])) || vs.length <= 30)
        plot.append(svg('circle',{cx:x(i),cy:y(n),r:2.6,fill:s.color}));
    });
    plot.append(svg('path',{d,stroke:s.color,'stroke-width':s.name==='Ecowitt'?2.7:1.9,
      'stroke-dasharray':s.dash || 'none',fill:'none','stroke-linejoin':'round'}));
    const dot = svg('circle',{r:4,fill:s.color,stroke:'#fff','stroke-width':1.6});
    markers.push({dot,vs});
  }
  plot.append(cursor,...markers.map(m=>m.dot));
  host.append(plot);
  return {
    plot,
    index(event) {
      const rect = plot.getBoundingClientRect();
      return Math.round(((event.clientX-rect.left)*w/rect.width - 54)/(w-70)*(timestamps.length-1));
    },
    show(i) {
      cursor.setAttribute('transform',`translate(${x(i)} 0)`);
      for (const {dot,vs} of markers) {
        dot.setAttribute('visibility',Number.isFinite(vs[i])?'visible':'hidden');
        if (Number.isFinite(vs[i])) dot.setAttribute('transform',`translate(${x(i)} ${y(vs[i])})`);
      }
    },
  };
}

const inspected = {};
function interactiveChart(host, lines, timestamps, field, comparing) {
  const key = comparing ? 'comparison' : 'history';
  const [name,unit] = units[field];
  const readout = elt('div',null,'inspection');
  readout.id = key+'-tooltip';
  readout.setAttribute('role','tooltip');
  const slider = elt('input',null,'time-picker');
  slider.type = 'range';
  slider.setAttribute('aria-describedby',readout.id);
  slider.setAttribute('aria-label','Inspect '+name+' at a shared time');
  slider.max = timestamps.length-1;
  const other = lines.filter(s=>s.name !== 'Ecowitt');
  const top = graph(host, name+' · '+unit,lines,timestamps,false);
  if (!top) return;
  host.insertBefore(readout,top.plot);
  host.append(slider);
  const bottom = comparing && other.length ? graph(host,'Difference from Ecowitt · '+(unit==='%'?'percentage points':unit),other,timestamps,true) : null;
  function show(index) {
    const i = Math.min(timestamps.length-1,Math.max(index,0));
    inspected[key] = timestamps[i];
    slider.value = i;
    top.show(i);
    bottom?.show(i);
    const time = when(timestamps[i])+' MT';
    readout.replaceChildren(elt('b',time));
    const spoken = [time];
    for (const s of lines) {
      const p = s.values[i];
      const delta = p?.delta != null ? ' (Δ '+signed(p.delta)+')' : '';
      const type = !comparing ? '' : s.name === 'Barefoot' ? ' prediction' : s.forecast ? ' forecast' : ' obs.';
      const label = s.name + type + ' ' + (p ? value(p.v)+' '+unit+delta+' · '+clockText(p.at) : '—');
      const item = elt('span',label);
      item.style.borderColor = s.color;
      if (p?.saved) item.title = 'Forecast saved '+when(p.saved)+' MT';
      readout.append(item);
      spoken.push(s.kind+' '+label);
    }
    slider.setAttribute('aria-valuetext',spoken.join(', '));
  }
  slider.addEventListener('input',()=>show(Number(slider.value)));
  for (const g of [top,bottom].filter(Boolean)) {
    for (const event of ['pointermove','pointerdown']) g.plot.addEventListener(event,e=>show(g.index(e)));
  }
  const selected = timestamps.indexOf(inspected[key]);
  const recent = timestamps.findLastIndex((t,i)=>t<=nowSeconds() && lines.some(s=>s.values[i]));
  show(selected >= 0 ? selected : recent >= 0 ? recent : 0);
}

function dailyHistory(rows) {
  const section = byId('daily-history');
  section.replaceChildren(elt('h2','Daily summaries'));
  const data = [...daysOf(rows)].reverse().map(([date,group])=>{
    const [lo,hi] = extent(group.map(r=>r.temperature_f));
    const [_,wind] = extent(group.map(r=>r.wind_mph));
    const button = elt('button',dateText(group[0].at));
    button.addEventListener('click',()=>{
      selectedDay = mountainParts(group[0].at).date;
      showDay();
      byId('day').focus();
    });
    return [button,value(lo),value(hi),value(wind),String(group.length),String(group.filter(r=>r.recovered).length)];
  });
  if (!data.length) return section.append(elt('p','No station samples for these dates.','guide'));
  section.append(elt('p','Select a day to open its journal. Extremes use available samples inside your range, including partial days.','guide'));
  reportTable(section,'Daily summaries',['Day','Low °F','High °F','Peak wind mph','Samples','Recovered'],data);
}

function renderExplorer(key) {
  const comparing = key === 'comparison';
  const host = byId(key+'-body');
  const metric = byId(key+'-field').value;
  const range = selectRange(key);
  const lines = sourceLines(metric);
  host.replaceChildren();
  if (comparing) {
    host.append(sourceControls(lines));
    currentComparison(lines,metric);
  } else {
    dailyHistory(!range ? [] : (currentStatus.history || []).filter(r => r.observed_at >= range.start &&
      r.observed_at < range.stop+range.step).map(r=>({...r,at:r.observed_at})));
  }
  if (!range) return host.append(elt('p','Choose a valid start and end within the available dates.','empty-data'));
  const active = comparing ? lines.filter(s=>enabled.has(s.name)) : [lines[0]];
  if (comparing && nowSeconds()-currentStatus.published_at > outlookLifetime) {
    host.append(elt('p','Stale snapshot · Saved '+when(currentStatus.published_at)+'. Forecast lines reflect the archive at that time.', 'empty-data'));
  }
  if (!active.length) return host.append(elt('p','Select a station or forecast to compare.','empty-data'));
  const timestamps = [];
  for (let t=range.start; t<=range.stop; t+=range.step) timestamps.push(t);
  const reference = sampleLine(lines[0],range,comparing);
  for (const s of active) {
    const map = sampleLine(s,range,comparing);
    s.values = timestamps.map(t=>{
      const p = map.get(t), ref = reference.get(t);
      if (p && ref && ref !== p && Math.abs(p.at-ref.at)<=1200) p.delta = p.v-ref.v;
      return p;
    });
  }
  host.append(elt('p',when(range.start)+' – '+when(range.stop)+' MT · '+(comparing ? 'Hourly' : '15-minute samples')+
    ' · Inspect with the chart or arrow keys on the slider.','guide'));
  interactiveChart(host,active,timestamps,metric,comparing);
}

function displayHealth(extra) {
  const s = currentStatus;
  const wasOpen = [...byId('coverage-report').querySelectorAll('details')].map(d=>d.open);
  const coverage = byId('coverage-report'), avail = byId('availability');
  const last = s.sources.find(r=>r.source === 'Weather station' || r.source.startsWith('Ecowitt '));
  byId('collection-time').textContent = 'Station collected '+when(last?.last_success_at)+' · Observed '+when(s.latest?.observed_at);
  coverage.replaceChildren();
  avail.replaceChildren();
  if (!extra) return coverage.append(elt('p','Coverage information unavailable.','guide'));
  const q = extra.coverage;
  const bar = elt('div',null,'slots');
  bar.setAttribute('aria-hidden','true');
  for (const v of q.slots) bar.append(elt('i',null,v?'present':'missing'));
  coverage.append(elt('h2',`${q.occupied} of ${q.expected} quarters covered · ${q.missing_slots} missing`),bar,
    elt('p','24 hours ending '+when(q.until)+' · Each segment covers 15 minutes. Green includes recovered readings. Stripes mark missing intervals.','guide'),
    elt('p','Archive since '+when(extra.first)+' · '+Number(s.counts.observations).toLocaleString()+' observations. History shows up to 30 days.','guide'));
  const capacity = {normal:'Archive size is within the monitoring limits.',
    watch:'Archive size is approaching a storage limit. Review capacity soon.',
    urgent:'Archive size needs attention to keep new readings flowing.'};
  if (Object.hasOwn(capacity,extra.capacity)) {
    const warning = elt('p',capacity[extra.capacity],extra.capacity==='normal'?'guide':'issues');
    if (extra.capacity!=='normal') warning.setAttribute('role','status');
    coverage.append(warning);
  }
  if (q.missing_slots) {
    const times = q.slots.flatMap((ok,i) => ok ? [] : [when(q.until-(q.slots.length-i)*900)]);
    const missing = elt('details',null,'issues');
    missing.append(elt('summary','Missing quarters'),elt('p',times.join(' · '),'guide'));
    coverage.append(missing);
  }
  const issues = elt('details',null,'issues');
  const warnings = Object.entries(q.flags);
  issues.append(elt('summary',warnings.length ? warnings.length+' sensor fields need review' : 'Sensor checks · No issues detected'));
  const details = Object.entries(q.valid).map(([key,n])=>[units[key][0],n+' / '+q.samples,
    Object.entries(q.flags[key] || {}).map(([reason,item])=>reason.replaceAll('_',' ')+' × '+item.count+' · last '+when(item.last_at)).join(', ') || '—']);
  reportTable(issues,'Sensor quality',['Measurement','Usable / samples','Checks'],details);
  issues.append(elt('p','A long run of identical values can be real. Recovered records may omit secondary sensors. Pressure calibration is unverified.','guide'));
  coverage.append(issues);
  coverage.querySelectorAll('details').forEach((d,i)=>{d.open=!!wasOpen[i];});
  const now = nowSeconds();
  const data = sourceLines('temperature_f').slice(1).map(s=>{
    const points = s.points;
    const newest = s.forecast ? Math.max(...points.map(p=>p.saved)) : points.at(-1)?.at;
    const ttl = s.name === 'Barefoot' ? 1200 : s.forecast ? 8*HOUR : 2*HOUR;
    const state = !points.length ? 'Unavailable' : now-newest>ttl ? 'Stale' : 'Recent';
    const availability = s.forecast ? points.filter(p=>p.at>now && now-p.saved<=ttl).length+' future hours' : points.length+' readings';
    return [s.name, s.kind, points.length ? when(newest) : '—',availability, state+(s.failed?' · Update failed':'')];
  });
  data.push(['NWS alerts','Official notices',when(extra.alerts.checked),'Firestone',
    extra.alerts.failed?'Update failed': !extra.alerts.checked?'Unavailable':isFresh(extra.alerts.checked,now)?'Recent':'Stale']);
  avail.append(elt('h2','What’s available'),elt('p','Temperature availability in this export. Regional observations expire after two hours, town forecasts after eight hours, local predictions and alert checks after 20 minutes.','guide'));
  reportTable(avail,'Temperature availability and alerts',['Source','Type','Last observed / saved','Available','Status'],data);
}
function updateViews() {
  if (typeof window === 'undefined' || areaView) return;
  const extra = currentStatus?.observatory;
  displayDashboard(extra);
  if (!byId('history').hidden && !byId('mc-status').hidden) microView.load(currentStatus?.published_at);
  if (!currentStatus) {
    if (!byId('lab').hidden) verificationView.load(null);
    if (!byId('history').hidden && !byId('climate').hidden) climateView.load(null);
    for (const id of ['history-body','comparison-body','collection-time'])
      byId(id).textContent = 'Archive unavailable. Retry the update.';
    return;
  }
  if (!byId('lab').hidden) verificationView.load(currentStatus.published_at);
  if (!byId('updates').hidden) displayHealth(extra);
  for (const key of ['comparison','history']) {
    if (byId(key).hidden) continue;
    if (key === 'history' && !byId('mc-status').hidden) continue;
    if (key === 'history' && !byId('climate').hidden) {
      climateView.load(currentStatus.published_at);
      continue;
    }
    const previous = document.activeElement;
    const host = byId(key+'-body');
    const index = [...host.querySelectorAll('input')].indexOf(previous);
    renderExplorer(key);
    if (index >= 0) host.querySelectorAll('input')[index]?.focus({preventScroll:true});
  }
}
function setupViews() {
  climateView.setup();
  for (const key of ['comparison','history']) {
    const select = byId(key+'-field');
    for (const field of Object.keys(units).slice(0,key==='comparison'?5:8)) {
      const [name,unit] = units[field];
      select.add(new Option(name+' · '+unit,field));
    }
    if (key==='history') byId(key+'-range').value='7';
    for (const id of ['field','range','from','to']) {
      byId(key+'-'+id).addEventListener('change',()=>{
        if (id === 'from' || id === 'to') byId(key+'-range').value='custom';
        delete inspected[key];
        if (currentStatus) renderExplorer(key);
      });
    }
  }
  let pending;
  window.addEventListener('resize',()=>{
    clearTimeout(pending);
    pending = setTimeout(()=>{if (currentStatus) updateViews();},120);
  });
}
function revealDetails() {
  const target = byId(location.hash.slice(1));
  let open = 'now';
  for (const key of ['comparison','history','lab','updates']) {
    const panel = byId(key);
    panel.hidden = !target || !panel.contains(target);
    if (!panel.hidden) open = key;
  }
  document.body.classList.toggle('in-lab',open !== 'now');
  for (const link of byId('views').children)
    link.setAttribute('aria-current', link.id === open+'-link' ? 'page' : 'false');
  document.title = byId(open+'-link').textContent+' · Barefoot Weather';
  if (open==='history' && target===byId('microclimate')) climateView.switchView('profile');
  if (open==='history' && target===byId('events')) climateView.switchView('events');
  if (open==='history' && target===byId('climate')) climateView.switchView(true);
  if (open==='history' && target && byId('station-log').contains(target)) climateView.switchView(false);
  if (currentStatus || statusError) updateViews();
  if (open === 'now') scheduleLandscape();
  const detail = target?.closest('details');
  if (detail) detail.open = true;
  if (!location.hash) return;
  const primary = open==='now' || target===byId(open) || target===byId('science');
  const heading = primary ? (open==='now' ? document.querySelector('.degrees') : byId(open).querySelector('h1')) : target;
  heading.tabIndex = -1;
  heading.focus({preventScroll:true});
  if (primary) window.scrollTo(0,0);
  else heading.scrollIntoView();
}
byId('retry').addEventListener('click', refresh);
byId('scrub').addEventListener('input', (e) => selectPoint(Number(e.target.value)));
byId('prev').addEventListener('click', () => selectPoint(position - 1));
byId('next').addEventListener('click', () => selectPoint(position + 1));
byId('switch-time').addEventListener('click', () => {
  lookingBack = !lookingBack;
  renderTrack();
});
byId('activity').addEventListener('change', loadActivity);
if (!areaView) {
  for (const id of ['check-metric', 'check-range', 'check-hour'])
    byId(id).addEventListener('change', () => {
      checkedHour = Number(byId('check-hour').value);
      revealed = false;
      renderCheck();
    });
  byId('reveal').addEventListener('click', () => {
    checkedHour = Number(byId('check-hour').value);
    revealed = !revealed;
    renderCheck();
  });
}
for (const id of ['temp', 'limit', 'gust', 'dry', 'max-temp', 'daylight'])
  byId(id).addEventListener('change', () => {
    try {
      localStorage.setItem(
        'barefoot-' + byId('activity').value,
        JSON.stringify([byId('temp').value, byId('limit').value, byId('gust').value, byId('dry').checked,
          byId('max-temp').value, byId('daylight').checked]),
      );
    } catch {}
    renderPlan();
  });
if (!areaView) {
  byId('day').addEventListener('change', (e) => {
    selectedDay = e.target.value;
    showDay();
  });
  byId('older').addEventListener('click', () => moveDay(-1));
  byId('newer').addEventListener('click', () => moveDay(1));
}
if (typeof window !== 'undefined') {
  if (areaView) byId('status-label').href = '#credits';
  else {
    window.addEventListener('hashchange', revealDetails);
    setupViews();
    revealDetails();
  }
  window.addEventListener('resize', scheduleLandscape);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  loadActivity();
}

// Keep the weather usable without canvas. Draw only the final selection per frame.
function scheduleLandscape() {
  if (!byId('art').getContext) return;
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(() => {
    const p = points[position];
    paintLandscape(p?.at ? p : { at: Date.now() / 1000 });
  });
}

function paintLandscape(point) {
  const canvas = byId('art'),
    c = canvas.getContext('2d'),
    W = canvas.clientWidth,
    H = canvas.clientHeight,
    scale = Math.min(window.devicePixelRatio || 1, 2, 2400 / W);
  if (!W || !H || !c) return;
  canvas.width = W * scale;
  canvas.height = H * scale;
  c.scale(scale, scale);
  let seed = 718;
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const mobile = W <= 760;
  const { hour, month } = mountainParts(point.at);
  // An illustrated seasonal light cycle. Cloud cover is not measured.
  const light = 12 - 2.5 * Math.cos(((month - 1) * Math.PI) / 6);
  const distance = light / 2 - Math.abs(hour - 12.5);
  const step = distance > 1 ? 0 : Math.min(6, Math.max(1, Math.floor(2 - distance)));
  const raining = point.rain > 0;
  const lean = Math.min(0.9, 0.1 + (point.w || 0) / 35);
  const sky = [
    ['#93b6c3', '#ffd399', '#ff915f'],
    ['#9fa9bf', '#ffbe88', '#f17e58'],
    ['#263b5e', '#655577', '#ce7475'],
    ['#172c47', '#454265', '#ab6882'],
    ['#132741', '#2f3958', '#76587b'],
    ['#112538', '#273453', '#57476a'],
    ['#101e32', '#21314c', '#4d4365'],
  ][step];
  const dusk = step >= 2;
  byId('sky').classList.toggle('night', dusk);
  if (!step) sky.splice(0, 3, '#7dbbd1', '#d6e6d7', '#ffdcaf');
  if (raining && !dusk) sky.splice(0, 3, '#89a6b3', '#c3d2cd', '#e1d7b9');
  const gr = c.createLinearGradient(0, 0, 0, H * 0.82);
  gr.addColorStop(0, sky[0]);
  gr.addColorStop(0.72, sky[1]);
  gr.addColorStop(1, sky[2]);
  c.fillStyle = gr;
  c.fillRect(0, 0, W, H);
  function disk(x, y, r, col) {
    c.fillStyle = col;
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    c.fill();
  }
  function line(x, y, u, v, col, w = 1) {
    c.strokeStyle = col;
    c.lineWidth = w;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(u, v);
    c.stroke();
  }
  function poly(points, col) {
    c.beginPath();
    points.forEach(([x, y]) => c.lineTo(x, y));
    c.closePath();
    c.fillStyle = col;
    c.fill();
  }
  const sx = W * (mobile ? 0.77 : 0.735),
    sy = H * (mobile ? 0.673 : 0.485) + step * H * 0.09,
    r = Math.min(W * 0.072, H * 0.094);
  let glow = c.createRadialGradient(sx, sy, 0, sx, sy, r * 4);
  glow.addColorStop(0, '#fff9bacc');
  glow.addColorStop(1, '#ffcc8000');
  if (!dusk && !raining) {
    disk(sx, sy, r * 4, glow);
    disk(sx, sy, r, '#ffface');
  }
  for (let j = 0; j < 200; j++) {
    const x = rand() * W,
      y = rand() * H * 0.71,
      size = 0.3 + rand() * 0.9;
    if (dusk && !raining && x > W * 0.48) disk(x, y, size, '#fffcdf99');
  }
  for (let j = 0; j < 35; j++) {
    let x = rand() * 1.35 * W - 0.12 * W,
      y = (0.2 + rand() * 0.51) * H,
      w = rand() * W * 0.18 + 12;
    if (x < W * 0.4 && y < H * 0.59) continue;
    for (let k = 0; k < 9; k++) {
      let xx = x + rand() * w * 0.65,
        yy = y + rand() * 10,
        ww = w * (rand() * 0.65 + 0.3);
      poly(
        [
          [xx, yy],
          [xx + ww * 0.5, yy - 1 - rand() * 2],
          [xx + ww, yy - 3],
          [xx + ww * 0.48, yy + 1],
        ],
        dusk ? '#ffcce409' : '#fff2c326',
      );
    }
  }
  const base = mobile ? 0.82 : 0.76,
    amp = mobile ? 0.105 : 0.24;
  const ridge = [
    [0, 0.11],
    [0.07, 0.24],
    [0.19, 0.05],
    [0.29, 0.2],
    [0.34, 0.11],
    [0.41, 0.32],
    [0.44, 0.22],
    [0.487, 0.61],
    [0.51, 0.51],
    [0.545, 0.85],
    [0.56, 0.82],
    [0.59, 1.13],
    [0.608, 1.05],
    [0.626, 1.18],
    [0.644, 0.96],
    [0.656, 1.02],
    [0.685, 0.67],
    [0.716, 0.47],
    [0.751, 0.6],
    [0.767, 0.49],
    [0.795, 0.81],
    [0.811, 0.73],
    [0.837, 0.87],
    [0.852, 0.71],
    [0.867, 0.78],
    [0.895, 0.55],
    [0.91, 0.59],
    [0.927, 0.42],
    [0.948, 0.47],
    [1, 0.16],
  ];
  function rough(a, b, v, depth, out) {
    if (!depth) {
      out.push(b);
      return;
    }
    let mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + v * (rand() - 0.5)];
    rough(a, mid, v * 0.57, depth - 1, out);
    rough(mid, b, v * 0.57, depth - 1, out);
  }
  function jag(p, noise) {
    let out = [p[0]];
    for (let j = 1; j < p.length; j++) rough(p[j - 1], p[j], noise, 4, out);
    return out;
  }
  const range = ridge.map(([x, y]) => [x * W, H * (base - y * amp)]);
  const edge = jag(range, H * 0.024);
  poly([...edge, [W, H], [0, H]], dusk ? '#30354f' : '#856570');
  c.save();
  c.clip();
  for (let j = 1; j < range.length - 1; j++) {
    const [x, y] = range[j];
    if (y > range[j - 1][1] || y > range[j + 1][1]) continue;
    const b = H * base,
      dx = (b - y) * 0.9;
    poly(
      jag(
        [
          [x, y - 1],
          [x + dx * 0.31, y + (b - y) * 0.44],
          [x + dx, b],
          [x - dx * 0.42, b],
          [x - dx * 0.14, y + (b - y) * 0.64],
          [x + dx * 0.06, y + (b - y) * 0.35],
        ],
        dx * 0.12,
      ),
      dusk ? '#272d46' : '#604f64',
    );
    poly(
      jag(
        [
          [x, y - 3],
          [x + dx * 0.23, y + dx * 0.36],
          [x + dx * 0.04, y + dx * 0.19],
          [x - dx * 0.18, y + dx * 0.46],
          [x - dx * 0.13, y + dx * 0.22],
          [x - dx * 0.53, y + dx * 0.54],
          [x - dx * 0.29, y + dx * 0.2],
          [x - dx * 0.78, y + dx * 0.42],
          [x - dx * 0.78, y - 10],
        ],
        dx * 0.1,
      ),
      dusk ? '#85728a' : '#f6bc8d',
    );
  }
  c.restore();
  for (let k = 0; k < 4; k++) {
    const levels = dusk
      ? ['#283349', '#203246', '#182e3b', '#132e31']
      : ['#73545b', '#4e4852', '#293f46', '#132e31'];
    const pts = [];
    for (let j = 0; j <= 26; j++) {
      const x = j / 26;
      pts.push([
        x * W,
        H *
          ((mobile ? 0.813 : 0.72) +
            k * (mobile ? 0.048 : 0.073) +
            0.032 * Math.sin(x * 8 + k * 1.85) +
            0.019 * Math.sin(x * 17 + k * 0.74) +
            rand() * 0.024),
      ]);
    }
    const rim = jag(pts, 4);
    poly([...rim, [W, H], [0, H]], levels[k]);
    if (k > 0)
      for (const [x, y] of rim) {
        let h = rand() ** 4 * 13 + 2;
        poly(
          [
            [x - h * 0.34, y + 2],
            [x, y - h],
            [x + h * 0.34, y + 3],
          ],
          levels[k],
        );
      }
  }
  const ink = '#132e31',
    S = Math.min(H / 545, W / 850 + 0.26),
    floor = H * (mobile ? 0.93 : 0.91);
  c.save();
  c.translate(W * (mobile ? 0.72 : 0.78), floor);
  c.scale(S, S);
  function box(x, y, w, h, color) {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  }
  // A farmhouse and the station mast.
  box(-72, -40, 128, 64, ink);
  poly(
    [
      [-83, -39],
      [-62, -66],
      [33, -66],
      [56, -39],
    ],
    dusk ? '#453c47' : '#984e3a',
  );
  box(-50, -77, 9, 20, ink);
  box(-53, -78, 15, 4, ink);
  poly(
    [
      [5, -39],
      [33, -65],
      [63, -38],
      [63, 6],
      [5, 6],
    ],
    ink,
  );
  line(2, -37, 33, -68, ink, 5);
  line(33, -68, 68, -37, ink, 5);
  for (const x of [-57, -33, -10, 18, 43]) {
    box(x, -30, 8, 14, '#ffc46e');
    line(x, -23, x + 8, -23, ink);
    line(x + 4, -30, x + 4, -16, ink);
  }
  box(30, -47, 7, 8, '#ffdf8e');
  box(-92, -6, 184, 34, ink);
  const mx = -125;
  line(mx, 8, mx, -110, ink, 3);
  line(mx - 15, -86, mx + 15, -86, ink, 3);
  box(mx - 17, -91, 9, 7, ink);
  box(mx + 10, -90, 6, 4, ink);
  line(mx - 13, -106, mx + 13, -106, ink, 2);
  disk(mx - 13, -106, 4, ink);
  disk(mx + 13, -106, 4, ink);
  disk(mx, -111, 3, ink);
  line(mx, -70, mx - 20, 5, ink);
  line(mx, -70, mx + 20, 5, ink);
  function tree(x, y, len, ang, n) {
    const u = x + Math.sin(ang) * len,
      v = y - Math.cos(ang) * len;
    line(x, y, u, v, ink, 0.48 + 0.12 * n * n);
    if (n > 0) {
      tree(u, v, len * (0.66 + rand() * 0.2), ang + rand() * 0.56 - 0.19, n - 1);
      tree(u, v, len * (0.55 + rand() * 0.22), ang - rand() * 0.61 - 0.12, n - 1);
      if (n > 3) tree(u, v, len * 0.57, ang + 0.61, n - 2);
    }
  }
  tree(104, 13, 43, 0.04, 8);
  tree(142, 22, 32, 0.14, 7);
  c.restore();
  for (let x = 0; x < W; x += 1.3) {
    let y = H * (0.94 + 0.021 * Math.sin((x / W) * 9));
    let h = (4 + rand() ** 4 * 30) * S;
    line(x, y, x + h * lean, y - h, ink, 1.3);
    if (rand() < 0.12) line(x + h * lean, y - h, x + h * (lean + 0.06), y - h - 4, ink, 2.2);
  }
  poly(
    [
      [0, H * 0.948],
      [W * 0.19, H * 0.96],
      [W * 0.45, H * 0.93],
      [W * 0.68, H * 0.937],
      [W * 0.82, H * 0.908],
      [W, H * 0.956],
      [W, H],
      [0, H],
    ],
    ink,
  );
  if (raining)
    for (let j = 0; j < 380; j++) {
      const x = rand() * W,
        y = rand() * H;
      line(x, y, x - 12 * lean, y + 12, '#daebf44c');
    }
  const pix = c.getImageData(0, 0, canvas.width, canvas.height),
    buf = pix.data;
  for (let j = 0; j < buf.length; j += 4) {
    const v = (rand() - 0.5) * 14 * Math.min(1, ((buf.length - j) / buf.length) * 10);
    buf[j] += v;
    buf[j + 1] += v;
    buf[j + 2] += v;
  }
  c.putImageData(pix, 0, 0);
}

refresh();
setInterval(refresh, 120000);
