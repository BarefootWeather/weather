'use strict';

// Treat civil day labels as calendar keys, never as observation instants.
// Local quarter-hour observations are grouped in America/Denver before export.
const Climate = (() => {
  const day = 86400000;
  const iso = ms => new Date(ms).toISOString().slice(0,10);
  const shift = (key,n) => iso(Date.parse(key)+day*n);
  const year = key => Number(key.slice(0,4));
  const finite = Number.isFinite;
  const sum = a => a.reduce((x,y)=>x+y,0);
  const avg = a => a.length ? sum(a)/a.length : null;
  const convert = (v,k,b=0) => finite(v) ? v*k+b : null;
  const names = {local:'Ecowitt', brighton:'Brighton 3 SE', fort:'Fort Lupton'};
  const products = {local:'Ecowitt · America/Denver',brighton:'NOAA GHCN-Daily USC00050950 · reporting day',
    fort:'CoAgMET Fort Lupton · fixed MST'};
  const metrics = {
    mean:['Average of daily high and low','°F'],high:['Highest temperature','°F'],low:['Lowest temperature','°F'],
    rain:['Accumulation','in'],snow:['Snowfall depth','in'],dew:['Mean dew point','°F'],
    rh:['Mean humidity','%'],wind:['Mean wind','mph'],gust:['Maximum gust','mph'],
    air:['Sample mean temperature','°F'],freeze:['Freeze days','days'],frost:['Near-freezing days','days'],
  };
  const precip = {local:'Gauge rain estimate',brighton:'Total precipitation · liquid equivalent',fort:'Liquid precipitation'};
  const grainNames = {day:'Daily',week:'Weekly',month:'Monthly',season:'Seasonal',year:'Annual'};

  function period(key, grain) {
    const y = year(key), m = Number(key.slice(5,7));
    const start = (yy,mm)=>iso(Date.UTC(yy,mm-1,1));
    if (grain==='week') {
      const monday = shift(key,-((new Date(key).getUTCDay()+6)%7));
      return [monday,shift(monday,6)];
    }
    if (grain==='year') return [start(y,1),y+'-12-31'];
    if (grain==='month') return [start(y,m),shift(start(y,m+1),-1)];
    if (grain==='season') {
      const first = m-(m%3);
      return [start(y,first),shift(start(y,first+3),-1)];
    }
    return [key,key];
  }
  function priorDate(key,years) {
    const mapped = (year(key)-years)+key.slice(4);
    return iso(Date.parse(mapped)) === mapped ? mapped : null;
  }
  function percentile(values,q) {
    if (values.length < 20) return null;
    const sorted = [...values].sort((a,b)=>a-b);
    const index = (sorted.length-1)*q, floor = Math.floor(index);
    return sorted[floor]+(index-floor)*(sorted[Math.ceil(index)]-sorted[floor]);
  }
  function decode(source,row) {
    const [date,max,min,p,w,g,h,d,n,expected,nw,ng,nh,nd,t] = row;
    const local = source==='local', noaa = source==='brighton';
    const factor = local ? 1 : noaa ? 0.18 : 1.8;
    const valid = count => !local || (expected>0 && count/expected>=0.9);
    const complete = valid(n);
    const high = complete ? convert(max,factor,local?0:32) : null;
    const low = complete ? convert(min,factor,local?0:32) : null;
    const ok = finite(high) && finite(low) && high>=low;
    return {date,source,high:ok?high:null,low:ok?low:null,mean:ok?(high+low)/2:null,
      freeze:ok?Number(low<=32):null,frost:ok?Number(low>32 && low<=36):null,
      rain:convert(p,local?1:noaa?1/254:1/25.4),snow:noaa?convert(w,1/25.4):null,
      trace:noaa ? g : 0,wind:noaa||!valid(nw)?null:convert(w,local?1:1/24/1.609344),
      gust:noaa||!valid(ng)?null:convert(g,local?1:3600/1609.344),
      rh:valid(nh)?h:null,dew:valid(nd)?d:null,air:complete?t:null,
      n,expected,nw,ng,nh,nd,observedMax:local?max:null,observedMin:local?min:null};
  }
  function prepare(raw) {
    const sources = {};
    for (const key of Object.keys(names))
      sources[key] = new Map(raw[key].map(r=>[r[0],decode(key,r)]));
    const baseline = {};
    for (const r of sources.brighton.values()) {
      if (year(r.date)>=1991 && year(r.date)<=2020 && finite(r.mean))
        (baseline[r.date.slice(5)] ??= []).push(r.mean);
    }
    const bands = {};
    for (const [key,values] of Object.entries(baseline))
      bands[key] = {p10:percentile(values,.1),p90:percentile(values,.9),sample:values.length};
    const normals = rows=>new Map(rows.map(r=>[r[0],r]));
    return {sources,bands,daily:normals(raw.daily),monthly:normals(raw.monthly),checks:raw.checks,asOf:raw.asOf};
  }
  function combine(values,field) {
    if (!values.length) return null;
    if (field==='low') return Math.min(...values);
    if (['high','gust'].includes(field)) return Math.max(...values);
    if (['freeze','frost','rain','snow'].includes(field)) return sum(values);
    return avg(values);
  }
  const reference = {high:1,low:2,mean:3};
  function aggregate(db, {from,to,grain,source,field,compare,years=0}) {
    const groups = [];
    const monthly = grain==='month';
    let group, total=0, gaps=0, normalTotal=0, normalGap=false;
    for (let date=from; date<=to; date=shift(date,1)) {
      if (!group || date>group.end) {
        const [begin,end] = period(date,grain);
        group = {begin,end,from:date,items:[]};
        groups.push(group);
      }
      group.to = date;
      const otherDay = years ? priorDate(date,years) : date;
      const primary = db.sources[source].get(date);
      const other = compare && otherDay ? db.sources[compare].get(otherDay) : null;
      const band = db.bands[date.slice(5)];
      group.items.push({date,primary,other,otherDay,band});
    }
    for (const g of groups) {
      const list = g.items;
      const vals = list.map(i=>i.primary?.[field]).filter(finite);
      g.n = vals.length;
      g.days = list.length;
      g.partial = g.begin!==g.from || g.end!==g.to || g.n!==g.days;
      const paired = list.filter(i=>finite(i.primary?.[field]) && finite(i.other?.[field]));
      g.paired = paired.length;
      g.value = combine(vals,field);
      g.match = combine(paired.map(i=>i.primary[field]),field);
      g.other = combine(paired.map(i=>i.other[field]),field);
      g.otherFrom = years ? priorDate(g.from,years) : g.from;
      g.otherTo = years ? priorDate(g.to,years) : g.to;
      if (years) {
        const dates = list.map(i=>i.otherDay).filter(Boolean);
        g.otherFrom = dates[0];
        g.otherTo = dates.at(-1);
      }
      if (grain==='day') {
        if (field==='mean') Object.assign(g,list[0].band);
        const norm = db.daily.get(g.from.slice(5));
        g.normal = norm?.[reference[field]];
        if (reference[field]) g.normalYears = norm?.[4];
      } else if (monthly && g.begin===g.from && g.end===g.to) {
        const norm = db.monthly.get(g.from.slice(5,7));
        // A monthly mean of daily highs is not the maximum for the month.
        if (field==='mean' || (field==='rain' && source==='brighton')) {
          g.normal = norm?.[field==='rain'?4:3];
          g.normalYears = norm?.[field==='rain'?6:5];
          if (norm) g.normalFlag = field==='rain' && norm[7] ? 'R' : 'S';
        }
      }
      if (!g.partial && finite(g.value) && finite(g.normal)) g.anomaly = g.value-g.normal;
      if (field==='rain' || field==='snow') {
        gaps += g.days-g.n;
        total += sum(vals);
        g.cumulative = g.n ? total : null;
        g.gaps = gaps;
        if (!finite(g.normal)) normalGap=true;
        if (!normalGap) g.normalTotal = normalTotal += g.normal;
      }
    }
    return groups;
  }

  function stats(items) {
    const days = items.filter(i=>finite(i.primary?.mean));
    const ranked = days.filter(i=>finite(i.band?.p10) && finite(i.band?.p90));
    const max = days.reduce((a,i)=>!a||a.high<i.primary.high?i.primary:a,null);
    const min = days.reduce((a,i)=>!a||a.low>i.primary.low?i.primary:a,null);
    return {count:days.length,high:max?.high,highDate:max?.date,low:min?.low,lowDate:min?.date,
      mean:avg(days.map(i=>i.primary.mean)),freeze:days.filter(i=>i.primary.freeze).length,
      frost:days.filter(i=>i.primary.frost).length,ranked:ranked.length,
      warm:ranked.filter(i=>i.primary.mean>i.band.p90).length,cold:ranked.filter(i=>i.primary.mean<i.band.p10).length};
  }
  return {names,products,metrics,precip,grainNames,shift,period,prepare,aggregate,stats,priorDate,percentile,decode};
})();
if (typeof module!=='undefined') module.exports=Climate;

const climateView = (() => {
  const {names,metrics,products,precip,grainNames,shift,period,aggregate,stats} = Climate;
  const el = id=>byId('cl-'+id);
  const val = id=>el(id).value;
  const number = Number.isFinite;
  const wet = field=>['rain','snow'].includes(field);
  const year = key=>Number(key.slice(0,4));
  const display = (n,field)=>number(n)?value(n,wet(field)?3:['freeze','frost'].includes(field)?0:1):'—';
  const title = (field,site)=>field==='rain'?precip[site]:metrics[field][0];
  let db, loading=false, loadedAt, page=0, inspectedDate, download, redraw, pending, needsRender=false;
  function choices(select, items) {
    const prior = select.value;
    select.replaceChildren(...items.map(([key,text])=>new Option(text,key)));
    if (items.some(([key])=>key===prior)) select.value=prior;
    else if (prior && select.id!=='cl-year') announceChange('That climate choice is unavailable. Showing '+(select.selectedOptions[0]?.textContent || 'available records')+'.');
  }
  function eligible(site,field) {
    if (['air','dew','rh'].includes(field)) return site==='local';
    if (['wind','gust'].includes(field)) return site!=='brighton';
    return field!=='snow' || site==='brighton';
  }
  function filters() {
    const site=val('site');
    choices(el('field'),Object.keys(metrics).filter(k=>eligible(site,k)).map(k=>[k,title(k,site)]));
    const field=val('field');
    const others = Object.entries(names).filter(([k])=>k!==site && eligible(k,field) && !wet(field));
    choices(el('compare'),[['','No overlay'],...others,['year','Same dates · other year']]);
    const years = new Set([...db.sources[site].keys()].map(year));
    choices(el('year'),[...years].reverse().filter(y=>y!==year(val('from'))).map(y=>[String(y),String(y)]));
    el('compare').querySelector('[value=year]').disabled=!val('year');
    if (val('compare')==='year'&&!val('year')) el('compare').value='';
    byId('year-choice').hidden=val('compare')!=='year';
  }
  function preset(span) {
    const today=dayKey(db.asOf);
    let from=shift(today,-29),to=today,grain='day';
    if (span==='all') {
      from=db.sources[val('site')].keys().next().value || today;
      grain=year(today)-year(from)>3?'year':'month';
    }
    if (span==='season') { from=period(today,'season')[0]; grain='week'; }
    if (span==='last') { from=(year(today)-1)+'-01-01'; to=(year(today)-1)+'-12-31'; grain='month'; }
    if (span==='ytd') { from=year(today)+'-01-01'; grain='month'; }
    page=0;
    inspectedDate=null;
    el('from').value=from;
    el('to').value=to;
    el('grain').value=grain;
    filters();
    render();
  }
  function summary(config,items) {
    const box=el('summary'), s=stats(items);
    const {source,field}=config;
    const readings=items.map(i=>i.primary?.[field]).filter(number);
    const amounts=items.map(i=>i.primary?.rain).filter(number);
    const days = items.length;
    const temp=(n,date)=>[number(n)?value(n)+'°F':'—',date||'No qualifying days'];
    const facts = [
      ['Highest',...temp(s.high,s.highDate)],['Lowest',...temp(s.low,s.lowDate)],
      ['Average of daily high and low',s.count?value(s.mean)+'°F':'—',s.count+' / '+days+' days'],
      ['Freezing and near-freezing days',s.count?s.freeze+' · '+s.frost:'—','≤32°F · >32 to 36°F'],
      ['Unusually warm and cold days',s.ranked?s.warm+' · '+s.cold:'—',s.ranked+' ranked days'],
      [source==='brighton'?'Precipitation':'Estimated liquid precipitation',amounts.length?value(amounts.reduce((a,b)=>a+b,0),2)+' in':'—',
        amounts.length+' / '+days+' days'+(amounts.length<days?' · partial':'')],
    ];
    const list = elt('dl',null,'cl-facts');
    for (const [label,v,note] of facts) {
      const block=elt('div');
      block.append(elt('dt',label),elt('dd',v),elt('dd',note));
      list.append(block);
    }
    const newest = [...db.sources[source].keys()].at(-1);
    box.replaceChildren(elt('h2',names[source]+' · Selected dates'),list);
    const note = `${readings.length} of ${days} dates with ${title(field,source).toLowerCase()}. Latest report ${newest || 'unavailable'}.`;
    const check=db.checks[source];
    el('origin').textContent=products[source]+' · '+note+(check?.[1]?' Last source update failed.':'');
    const today=dayKey(db.asOf), live=currentStatus?.latest;
    if (source==='local' && config.to===today && live && number(live.temperature_f)) {
      const row=db.sources.local.get(today);
      box.append(elt('p',`${isFresh(live.observed_at,nowSeconds())?'Latest':'Stale'} Ecowitt temperature ${value(live.temperature_f)}°F · ${when(live.observed_at)} MT. `+
        (row?`Today has ${row.n} of ${row.expected} 15-minute temperature readings. `:'')+'Today’s observed range is provisional.','guide'));
    }
    box.append(elt('p','Extremes cover observed dates in this selection only. Warm and cold compare daily midpoints to Brighton’s 1991–2020 upper and lower tenths.','guide'));
  }
  function charts(config,groups) {
    const {source,compare,years,field,grain}=config;
    const host=el('plot');
    const unit=metrics[field][1];
    const label=title(field,source)+' · '+unit;
    const legend=elt('div',null,'cl-legend');
    host.replaceChildren(legend);
    const times=groups.map(g=>Date.parse(g.from)/1000);
    const otherLabel=years?'From '+val('year'):names[compare];
    const line=(name,key,color,dash='')=>({name,color,dash,values:groups.map(g=>({v:g[key],delta:g[key]}))});
    const lines=[line(names[source],'value','#07594f')];
    if (compare) {
      if (groups.some(g=>g.paired && g.paired!==g.n))
        lines.push(line('Matched '+names[source],'match','#70449a','3 3'));
      lines.push(line(otherLabel+' · matched','other','#b34c19','7 3'));
    }
    const normal=groups.some(g=>number(g.normal));
    const band=groups.some(g=>number(g.p10));
    if (normal) lines.push(line('Brighton normal · 1991–2020','normal','#204b83','10 4'));
    if (band) lines.push(line('Brighton P10','p10','#65988d','3 4'),line('Brighton P90','p90','#65988d','3 4'));
    for (const s of lines) legend.append(legendItem(s));
    if (!groups.some(g=>g.n)) {
      host.replaceChildren(elt('p','No usable readings for this range. Try Full record or choose another observation site.','empty-data'));
      return;
    }
    const tip=elt('div',null,'inspection');
    host.append(tip);
    const opts={positive:wet(field)||['wind','gust','rh','freeze','frost'].includes(field),tick:i=> {
      const date=groups[i].from;
      if (grain==='year') return date.slice(0,4);
      return times.at(-1)-times[0]<31536000?date.slice(5):date.slice(0,7);
    }};
    const plots=[graph(host,label,lines,times,false,{...opts,band:band?groups:null})];
    const slider=elt('input',null,'time-picker');
    slider.type='range';
    slider.id='cl-inspection';
    slider.max=groups.length-1;
    slider.setAttribute('aria-label','Inspect climate periods');
    host.append(slider);
    const extras=[];
    if (wet(field)) {
      const cumulative=[line(names[source]+' running total','cumulative','#07594f')];
      if (groups.some(g=>number(g.normalTotal))) cumulative.push(line('Normal total','normalTotal','#204b83','10 4'));
      extras.push(...cumulative);
      plots.push(graph(host,'Cumulative '+(field==='snow'?'snowfall':'precipitation')+' · in',cumulative,times,false,opts));
    }
    if (groups.some(g=>number(g.anomaly))) {
      const delta=line(source==='brighton'?'Anomaly':'Difference from regional normal','anomaly','#98431e');
      extras.push(delta);
      plots.push(graph(host,delta.name+' · '+unit,[delta],times,true,opts));
    }
    if (compare && !groups.some(g=>g.paired)) host.append(elt('p','No matching dates for the comparison series.','guide'));
    function inspect(idx) {
      const i=Math.max(0,Math.min(groups.length-1,idx)), g=groups[i];
      if (inspectedDate===g.from && tip.childElementCount) return;
      inspectedDate=g.from;
      slider.value=i;
      for (const plot of plots) plot.show(i);
      const date=g.to===g.from?g.from:g.from+' – '+g.to;
      tip.replaceChildren(elt('b',date+' · '+g.n+'/'+g.days+' days'+(g.partial?' · partial':'')));
      for (const s of [...lines,...extras]) {
        const v=s.values[i].v;
        const item=elt('span',s.name+' '+display(v,field)+(number(v)?' '+unit:''));
        item.style.borderColor=s.color;
        tip.append(item);
      }
      if (band) tip.append(elt('span',(g.sample||0)+' reference years'));
      if (g.normalYears) tip.append(elt('span',g.normalYears+' years in normal'+(g.normalFlag==='R'?' · representative':'')));
      if (g.gaps) tip.append(elt('span',g.gaps+' missing days · partial subtotal'));
      if (compare) tip.append(elt('span',g.paired+' matched dates'+(years&&g.otherFrom?' · '+g.otherFrom+' to '+g.otherTo:'')));
      slider.setAttribute('aria-valuetext',[...tip.children].map(c=>c.textContent).join(', '));
    }
    for (const plot of plots) {
      for (const event of ['pointermove','pointerdown']) plot.plot.addEventListener(event,e=>inspect(plot.index(e)));
    }
    slider.oninput=()=>inspect(Number(slider.value));
    const previous=groups.findIndex(g=>g.from===inspectedDate);
    if (previous<0 && inspectedDate) announceChange('That climate period is unavailable. Showing the most recent period with data.');
    inspect(previous>=0?previous:groups.findLastIndex(g=>g.n));
  }
  function report(config,groups) {
    const {source,compare,field,grain}=config;
    const unit=metrics[field][1], format=n=>display(n,field);
    const columns=['Period','Days',title(field,source)+' · '+unit];
    const hasNormal=groups.some(g=>number(g.normal));
    if (hasNormal) columns.push('Normal',source==='brighton'?'Anomaly':'Offset');
    if (compare) columns.push('Matched days','Matched site',config.years?'Other year':names[compare]);
    if (wet(field)) columns.push('Running total');
    const host=el('table');
    const rows=groups.map(g=>{
      const row=[g.from+(g.to===g.from?'':' – '+g.to),g.n+'/'+g.days+(g.partial?' · partial':''),format(g.value)];
      if (hasNormal) row.push(format(g.normal)+(g.normalFlag==='R'?' R':''),format(g.anomaly));
      if (compare) row.push(String(g.paired),format(g.match),format(g.other));
      if (wet(field)) row.push(format(g.cumulative)+(g.gaps?' · partial':''));
      return row;
    });
    rows.reverse();
    if (page*12>=rows.length && page) {
      page=Math.max(0,Math.ceil(rows.length/12)-1);
      announceChange('There are fewer climate records. Showing the last available page.');
    }
    function show() {
      host.replaceChildren();
      reportTable(host,'Climate periods',columns,rows.slice(page*12,page*12+12));
      if (rows.length<=12) return;
      const nav=elt('div',null,'quick-dates');
      const prev=elt('button','← Newer'),next=elt('button','Older →');
      prev.id='cl-newer';
      next.id='cl-older';
      prev.disabled=page===0;
      next.disabled=page*12+12>=rows.length;
      const turn=delta=>{
        page+=delta;
        show();
        const button=el(delta>0?'older':'newer');
        (button.disabled?host.querySelector('button:enabled'):button)?.focus({preventScroll:true});
      };
      prev.onclick=()=>turn(-1);
      next.onclick=()=>turn(1);
      nav.append(prev,elt('span',`Page ${page+1} of ${Math.ceil(rows.length/12)}`),next);
      host.append(nav);
    }
    show();
    download = ()=>{
      const header=['source','product','from','through','aggregation','metric','unit','value','days_used','days_expected',
        'partial','high_f','low_f','mean_midpoint_f','valid_temperature_days','freeze_days','near_freezing_days',
        'warm_days','cold_days','ranked_days','brighton_reference','normal','normal_years','normal_flag','offset',
        'empirical_p10_f','empirical_p90_f','reference_samples','running_subtotal_in','missing_days_to_date',
        'trace_days','comparison','comparison_from','comparison_through','paired_days','matched_primary','matched_other',
        'station_temperature_slots','expected_slots','retrieved_utc','export_utc'];
      const body=groups.map(g=>{
        const s=stats(g.items);
        const check=db.checks[source]?.[0];
        const ref = number(g.normal)||s.ranked||number(g.sample);
        const primary = g.items[0].primary;
        return [names[source],products[source],g.from,g.to,grain,title(field,source),unit,g.value,g.n,g.days,g.partial,
          s.high,s.low,s.mean,s.count,s.count?s.freeze:null,s.count?s.frost:null,s.ranked?s.warm:null,s.ranked?s.cold:null,
          s.ranked,ref?'NOAA Brighton 3 SE USC00050950 1991-2020':'',g.normal,g.normalYears,g.normalFlag||(number(g.normal)?'S':''),
          g.anomaly,g.p10,g.p90,g.sample,g.cumulative,g.gaps,
          source==='brighton'&&wet(field)?g.items.filter(i=>i.primary?.trace&(field==='rain'?1:2)).length:null,
          products[compare],compare?g.otherFrom:null,compare?g.otherTo:null,compare?g.paired:null,g.match,g.other,
          grain==='day'?primary?.n:null,grain==='day'?primary?.expected:null,
          check?new Date(check*1000).toISOString():null,new Date(db.asOf*1000).toISOString()];
      });
      const csv=[header,...body].map(row=>row.map(v=>typeof v==='number'?Number(v.toFixed(5)):
        '"'+String(v??'').replaceAll('"','""')+'"').join(',')).join('\r\n');
      const link=elt('a');
      link.download=`barefoot-${source}-${field}-${grain}-${config.from}-${config.to}.csv`;
      link.href=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),5000);
    };
  }

  function render() {
    if (!db || byId('climate').hidden) {needsRender=true;return;}
    needsRender=false;
    redraw=null;
    const from=val('from'),to=val('to'),source=val('site'),field=val('field'),grain=val('grain');
    const years=val('compare')==='year'?year(from)-Number(val('year')):0;
    const compare=years?source:val('compare');
    const config={from,to,source,field,grain,years,compare};
    const invalid=!from||!to||from>to||!el('from').validity.valid||!el('to').validity.valid;
    el('csv').disabled=invalid;
    if (invalid) {
      for (const id of ['summary','plot','method','table']) el(id).replaceChildren();
      el('origin').textContent='Choose valid dates in order within the archive.';
      return;
    }
    const groups=aggregate(db,config);
    const items=groups.flatMap(g=>g.items);
    summary(config,items);
    redraw=()=>charts(config,groups);
    redraw();
    const notes=['Average of daily high and low is (high + low) / 2. Period means weight each usable day equally. Partial periods show available dates only.'];
    if (compare) notes.push('The overlay uses only dates with both measurements. Matched columns use the same dates for both sites or years.');
    if (wet(field)) notes.push('Totals count available days only. Gaps make all later running sums partial. Select Brighton total precipitation and Monthly for NOAA normals.');
    if (field==='mean') notes.push('Daily and monthly normal lines describe Brighton. Offsets require complete periods. A difference at another site is a regional comparison.');
    if (['wind','gust','rh','dew','air'].includes(field)) notes.push('These fields have no compatible official normal here. Missing sensor days stay blank.');
    el('method').textContent=notes.join(' ');
    report(config,groups);
  }
  function inventory() {
    const host=el('inventory');
    host.replaceChildren();
    const rows=Object.keys(names).map(key=>{
      const r=[...db.sources[key].values()];
      const obs=r.filter(v=>number(v.mean));
      const s=stats(obs.map(primary=>({primary})));
      return [names[key],r.length?r[0].date+' – '+r.at(-1).date:'No records',String(s.count),
        s.count?value(s.high)+' · '+s.highDate:'—',s.count?value(s.low)+' · '+s.lowDate:'—'];
    });
    reportTable(host,'Available station records',['Site','Archive dates','Usable temperature days','Highest °F','Lowest °F'],rows);
    for (const [key,name] of Object.entries({brighton:'NOAA observations',fort:'CoAgMET observations',daily:'NOAA daily normals',monthly:'NOAA monthly normals'})) {
      const [at,failed]=db.checks[key]||[];
      host.append(elt('p',name+' · '+(at?'Retrieved '+when(at)+' MT':'Unavailable')+(failed?' · Refresh failed':'')));
    }
  }
  let requestedDay;
  function inspect(date,field) {
    requestedDay={date,field};
    if (!db || loading) return;
    requestedDay=null;
    el('site').value='local';
    filters();
    el('field').value=field;
    el('grain').value='day';
    el('from').value=el('to').value=date;
    el('compare').value='';
    page=0;
    inspectedDate=date;
    filters();
    render();
  }
  async function load(published) {
    if (loading) {pending=published;return;}
    if (db && loadedAt===published) {
      const plot=el('plot'), chart=plot.querySelector('.series');
      if (needsRender) render();
      else if (chart && Math.abs(plot.clientWidth-chart.viewBox.baseVal.width)>1) redraw?.();
      return;
    }
    loading=true;
    pending=published;
    const message=byId('climate-message');
    if (!db) message.textContent='Loading daily records…';
    byId('climate-retry').hidden=true;
    try {
      const raw=await json('./data/climate.json');
      if (olderSnapshot(raw.asOf,db?.asOf)) throw Error('Older archive');
      const fresh=!db;
      if (!raw.asOf || raw.asOf>nowSeconds()+300) throw new Error('Invalid snapshot');
      keepView(()=>{
        db=Climate.prepare(raw);
        loadedAt=published;
        const missing=['daily','monthly','brighton','fort'].filter(k=>!raw[k].length||db.checks[k]?.[1]);
        message.textContent=(missing.length?'Some regional data are unavailable or outdated. See source coverage. ':'')+
          (nowSeconds()-raw.asOf>86400?'Archive snapshot from '+when(raw.asOf)+' MT.':'');
        byId('climate-ready').hidden=false;
        const min=[...Object.values(db.sources)].map(m=>m.keys().next().value).filter(Boolean).sort()[0]||dayKey(raw.asOf);
        for (const id of ['from','to']) {
          el(id).min=period(min,'year')[0] < shift(dayKey(raw.asOf),-29) ? period(min,'year')[0] : shift(dayKey(raw.asOf),-29);
          el(id).max=dayKey(raw.asOf);
        }
        inventory();
        if (fresh) {
          filters();
          el('compare').value='brighton';
          preset('30');
        } else {filters();render();}
      });
    } catch {
      message.textContent=db?'Could not refresh. Showing the archive from '+when(db.asOf)+' MT.':'Daily archive unavailable. The station journal is separate.';
      byId('climate-retry').hidden=false;
    } finally {
      loading=false;
      if (pending!==published) load(pending);
      else if (requestedDay && loadedAt===published) inspect(requestedDay.date,requestedDay.field);
    }
  }
  function refreshView() {
    if (!currentStatus && !statusError) return;
    const stamp=currentStatus?.published_at;
    if (!byId('insights').hidden) insightView.load(stamp);
    else if (!byId('mc-status').hidden) microView.load(stamp);
    else if (!byId('climate').hidden) load(stamp);
    else if (currentStatus) renderExplorer('history');
  }
  function switchView(climate,refresh=true) {
    const selected = climate===true ? 'climate' : climate===false ? 'journal' : climate;
    for (const [key, id] of Object.entries({climate:'climate',insights:'insights',journal:'station-log',profile:'microclimate',events:'events'})) {
      byId(id).hidden=key!==selected;
      byId(key+'-link').setAttribute('aria-pressed',String(key===selected));
    }
    const micro = selected==='profile' || selected==='events';
    byId('mc-status').hidden=!micro;
    if (refresh) refreshView();
  }
  function setup() {
    choices(el('grain'),Object.entries(grainNames));
    microView.setup();
    for (const id of ['profile','events']) byId(id+'-link').onclick=()=>switchView(id);
    byId('insights-link').onclick=()=>switchView('insights');
    byId('journal-link').onclick=()=>switchView(false);
    byId('climate-link').onclick=()=>switchView(true);
    byId('climate-retry').onclick=()=>{loadedAt=null; load(currentStatus?.published_at);};
    el('csv').onclick=()=>download?.();
    for (const button of el('dates').querySelectorAll('button'))
      button.onclick=()=>preset(button.dataset.span);
    for (const id of ['site','field','grain','from','to','compare','year'])
      el(id).onchange=()=>{
        if (['grain','from','to'].includes(id)) {page=0;inspectedDate=null;}
        filters();
        render();
      };
  }
  return {setup,switchView,refreshView,load,inspect,resize:()=>redraw?.()};
})();
