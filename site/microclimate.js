'use strict';

// Aggregates and event thresholds depend only on the versioned, numeric archive.
const Micro = (() => {
  const fields = {
    temperature_f:['Temperature','°F'], wind_mph:['Wind speed','mph'], humidity_pct:['Humidity','%'],
    dew_point_f:['Dew point','°F'], rain_in:['Rain estimate','in'],
  };
  const sources = {
    'Erie Municipal':'Airport observation','Vance Brand':'Airport observation','Denver International':'Airport observation',
    nws:'NWS forecast', hrrr:'HRRR forecast', gfs:'GFS Global forecast', ifs:'IFS forecast',
    blend:'Best Match blend', local:'Bias-corrected NWS', adaptive:'Barefoot Forecast · active', v2:'Barefoot V2 · background',
  };
  const airport = key => sources[key]==='Airport observation';
  const name = key => airport(key) ? key+' obs.' : sources[key];
  const rules = {
    change:['Rapid temperature change','change','± °F over 1 h',8,'abs','temperature_f'],
    wind:['Strong wind','wind','At least · mph',15,'high','wind_mph'],
    gust:['Wind gust','gust','At least · mph',25,'high','wind_mph'],
    freeze:['Freezing air','temp','At most · °F',32,'low','temperature_f'],
    pressure:['Pressure change','pressure','± hPa over 3 h',2,'abs','temperature_f'],
    rain:['Hourly rain','rain','At least · in',0.1,'high','rain_in'],
    heat:['Heat','temp','At least · °F',90,'high','temperature_f'],
    cold:['Cold','temp','At most · °F',15,'low','temperature_f'],
  };

  function episodes(signals,key,limit) {
    const [,stream,,,mode] = rules[key];
    const strength = v => mode==='abs' ? Math.abs(v) : mode==='low' ? -v : v;
    const out=[];
    let current;
    for (const [t,v,start=t] of signals[stream]) {
      if (strength(v)<(mode==='low' ? -limit : limit)) {
        current=null;
        continue;
      }
      if (!current || t-current.end>(stream==='rain'?3600:1800) ||
          (mode==='abs' && Math.sign(v)!==Math.sign(current.peak))) {
        current={start,first:t,end:t,peak:v,peakAt:t,n:0};
        out.push(current);
      }
      current.end=t;
      current.n++;
      if (strength(v)>strength(current.peak)) {
        current.peak=v;
        current.peakAt=t;
      }
    }
    return out.reverse();
  }

  function pick(point,key,cut=Infinity) {
    const options=point?.[2]?.[key] || [];
    if (airport(key)) return options[0];
    return options.reduce((best,x)=>x[0]<cut && (!best || x[0]>best[0]) ? x : best, null);
  }

  function quantile(values,p) {
    const v=[...values].sort((a,b)=>a-b);
    if (!v.length) return null;
    const x=p*(v.length-1), i=Math.floor(x);
    return v[i]+(x-i)*(v[Math.ceil(x)]-v[i]);
  }
  const median = v=>quantile(v,.5);
  function describe(points,day) {
    const diffs=points.map(p=>p[1]-p[2]);
    const days=new Set(points.map(p=>day(p[0]))).size;
    return {n:points.length,days,first:points[0]?.[0],last:points.at(-1)?.[0],
      local:median(points.map(p=>p[1])),ref:median(points.map(p=>p[2])),
      delta:median(diffs),lo:quantile(diffs,.25),hi:quantile(diffs,.75)};
  }
  function matches([at,light,values],season,condition,day) {
    const month=Number(day(at).slice(5,7));
    if (season!=='' && Math.floor((month%12)/3)!==Number(season)) return false;
    if (condition==='day') return light;
    if (condition==='night') return !light;
    if (condition==='frost') return values.temperature_f?.[1]<=36;
    if (condition==='wet') return values.rain_in?.[1]>=.01;
    return true;
  }
  function profile(db,source,season,condition,day) {
    const subset=db.hours.filter(h=>matches(h,season,condition,day));
    const stats={};
    for (const field of Object.keys(fields)) {
      const points=[];
      for (const [, ,obs] of subset) {
        const p=obs[field], ref=pick(p,source);
        if (ref) points.push([p[0],p[1],ref[1]]);
      }
      stats[field]=describe(points,day);
    }
    // Compare rates over the same two hours. Never stitch different forecast runs.
    const endpoints=new Map(subset.filter(h=>h[2].temperature_f).map(h=>[h[2].temperature_f[0],h]));
    const dayRates=[],nightRates=[];
    for (const [t,v,start] of db.signals.change) {
      const a=endpoints.get(start), b=endpoints.get(t);
      if (!a || !b || a[1]!==b[1] || b[0]-a[0]!==3600) continue;
      const p=a[2].temperature_f, q=b[2].temperature_f;
      let ref=null;
      if (airport(source)) {
        const x=pick(p,source), y=pick(q,source);
        if (x && y && Math.abs(y[0]-x[0]-3600)<=600) ref=(y[1]-x[1])*3600/(y[0]-x[0]);
      } else {
        const runs=new Map(q[2][source] || []);
        const x=(p[2][source] || []).filter(r=>runs.has(r[0])).sort((a,b)=>b[0]-a[0])[0];
        if (x) ref=runs.get(x[0])-x[1];
      }
      (a[1]?dayRates:nightRates).push([t,v*3600/(t-start),ref]);
    }
    return {stats,dayRates,nightRates,subset};
  }

  function replay(db,event,field,before) {
    const map=new Map(db.hours.map(h=>[h[0],h[2][field]]));
    const rows=[];
    for (let at=Math.ceil((event.start-21600)/3600)*3600; at<=event.end+720; at+=3600) {
      const p=map.get(at), stamp=p?.[0]??at;
      const start=stamp-(field==='rain_in'?3600:0);
      const during=start>=event.start && stamp<=event.end;
      const prior=stamp<event.start || (field==='rain_in' && stamp===event.start);
      const values={};
      for (const key of Object.keys(sources)) {
        const ref=pick(p,key,before?event.start:Infinity);
        if (ref) values[key]=ref;
      }
      rows.push({at,point:p,values,during,prior});
    }
    return rows;
  }
  return {rules,fields,sources,name,airport,episodes,pick,median,describe,matches,profile,replay};
})();
if (typeof module!=='undefined') module.exports=Micro;

const microView = (() => {
  const el = id=>byId('mc-'+id);
  const note = text=>elt('p',text,'guide');
  const {fields,rules,sources,name,airport}=Micro;
  const fmt=(v,key)=>value(v,key==='rain_in'?3:1);
  const diff=(v,key)=>(v>0?'+':'')+fmt(v,key);
  const unit=key=>key==='humidity_pct'?'pp':fields[key][1];
  const span=(a,b)=>dayKey(a)===dayKey(b)?dayKey(a):dayKey(a)+' – '+dayKey(b);
  let db,loaded,loading,events=[],chartWidth;

  const patterns=id=>byId('patterns-'+id);
  function profile(control) {
    const host=control('findings'), key=control('peer').value;
    const {stats,dayRates,nightRates,subset}=Micro.profile(db,key,control('season').value,control('filter').value,dayKey);
    host.replaceChildren(elt('h2','How does the station differ?'));
    const field=control('insight').value, s=stats[field];
    if (s.days>=5 && s.n>=24) {
      host.append(elt('p',`The median Ecowitt ${fields[field][0].toLowerCase()} difference from ${airport(key)?key:name(key)} was ${diff(s.delta,field)} ${unit(field)} across ${s.n} paired hours on ${s.days} days (${span(s.first,s.last)}). The middle half ranged from ${diff(s.lo,field)} to ${diff(s.hi,field)} ${unit(field)}. ${airport(key)?'Site exposure and sensor height may differ.':'This includes forecast error.'}`,'mc-insight'));
    } else host.append(note(subset.length?fields[field][0]+' · '+s.n+' paired hours on '+s.days+' dates. A pattern summary needs 24 pairs across at least five dates.':'No station hours match these filters.'));
    if (subset.length) {
      const rows=Object.entries(stats).map(([k,s])=>[fields[k].join(' · '),fmt(s.local,k),fmt(s.ref,k),
        s.n?diff(s.delta,k)+' '+unit(k):'—',s.n>=4?diff(s.lo,k)+' to '+diff(s.hi,k):'—',
        s.n+' / '+s.days,s.n?span(s.first,s.last):'—']);
      reportTable(host,'Paired hourly medians',['Measurement','Ecowitt',name(key),'Median Δ','Typical range of differences','Pairs / days','Dates'],rows);
      host.append(note('Medians use matching hours only. Δ is the paired difference. Humidity differences use percentage points (pp).'));
      host.append(elt('h2','Day and night at Ecowitt'));
      const rate=(title,rows)=>{
        const paired=Micro.describe(rows.filter(r=>r[2]!==null),dayKey);
        return [title, rows.length?diff(Micro.median(rows.map(r=>r[1])))+' °F/h':'—',
          rows.length+' / '+new Set(rows.map(r=>dayKey(r[0]))).size,
          rows.length?span(rows[0][0],rows.at(-1)[0]):'—',
          paired.n?diff(paired.delta)+' °F/h':'—',paired.n+' / '+paired.days,
          paired.n?span(paired.first,paired.last):'—'];
      };
      reportTable(host,'Signed station temperature rates',['Period','Median rate','Hours / days','Dates','Δ vs '+name(key),'Pairs / days','Paired dates'],
        [rate('Daylight',dayRates),rate('Night',nightRates)]);
      const temp=subset.filter(h=>h[2].temperature_f),rain=subset.filter(h=>h[2].rain_in);
      const wet=rain.filter(h=>h[2].rain_in[1]>=.01);
      host.append(note('Positive means warming. Negative means cooling. '+
        (temp.length?`Air was at or below 36°F in ${temp.filter(h=>h[2].temperature_f[1]<=36).length} of ${temp.length} sampled hours. `:'')+
        (rain.length?`${wet.length} of ${rain.length} screened hours had at least 0.01 in of rain. Largest hour · ${value(Math.max(...rain.map(h=>h[2].rain_in[1])),3)} in.`:'No screened rain hours.')));
    }
  }

  function watch() {
    const host=el('watch');
    host.replaceChildren(note('Compare recent V2 errors with the previous period on matching hours.'));
    el('watch-notes').replaceChildren(note(db.model+' · '+db.issues+' eligible saved batches in the scoring archive. Each comparison uses the same hours for V2, NWS and persistence. Windows cover the past 7 days and the preceding 21 days.'));
    const states={sparse:'Insufficient coverage',absolute:'Review rising error',relative:'Review loss vs baseline',quiet:'No threshold crossed'};
    const cell=r=>r[0]?r.slice(2).map(v=>value(v,2)).join(' / ')+' · '+r[0]+' h, '+r[1]+' d':'—';
    if (db.monitor.length) reportTable(host,'Paired mean absolute errors',
      ['Measurement · lead','Prior MAE · V2 / NWS / last','Recent MAE · V2 / NWS / last','Watch'],
      db.monitor.map(([k,h,a,b,status])=>[fields[k][0]+' · '+unit(k)+' · '+h+' h',cell(a),cell(b),states[status]]));
    else host.append(note('No completed V2 matches yet.'));
    el('watch-notes').append(note('Watch requires 48 paired hours on five dates and 144 on 14 earlier dates. A rise of 0.5°F, 0.5 mph or 2 percentage points in MAE or in excess error versus the lower baseline triggers review. Weather mix can shift these numbers. This check monitors the background V2 candidate. Barefoot Forecast remains the active method.'));
  }
  const colors=['#164d46','#ac4b1c','#4566aa','#77456e','#67611e','#a12842','#066487','#5e6745','#8f4c26','#5368a2','#843a9c','#097370'];
  let eventTime,eventKey,redraw,pending;
  function chart(rows,keys,field) {
    const host=el('chart'), [label,u]=fields[field];
    const legend=elt('div',null,'cl-legend');
    const lines=['station',...keys].map((key,i)=>{
      const line={name:i?name(key):'Ecowitt',color:colors[i],dash:!i?'':airport(key)?'3 3':i%2?'9 4':'6 3 2 3',
        values:rows.map(r=>{
          const pair=i?r.values[key]:r.point;
          return pair?{v:pair[1],stamp:pair[0]}:null;
        })};
      legend.append(legendItem(line));
      return line;
    });
    host.replaceChildren();
    chartWidth=host.clientWidth;
    const g=graph(host,label+' · '+u+(field==='rain_in'?' · hour ending':''),lines,rows.map(r=>r.at),false,
      {positive:field==='rain_in',pointsOnly:field==='rain_in'});
    if (!g) return;
    host.insertBefore(legend,g.plot);
    const during=rows.flatMap((row,i)=>row.during?[i]:[]);
    if (during.length) {
      const step=(g.plot.viewBox.baseVal.width-70)/Math.max(1,rows.length-1);
      const x=i=>54+step*Math.max(0,Math.min(rows.length-1,i));
      const left=x(during[0]-.5);
      g.plot.prepend(svg('rect',{x:left,width:x(during.at(-1)+.5)-left,y:0,height:198,fill:'#dbe6d6'}));
    }
    const slider=elt('input',null,'time-picker'),readout=elt('div',null,'inspection');
    slider.type='range';
    slider.max=rows.length-1;
    slider.id='mc-inspection';
    slider.setAttribute('aria-label','Inspect event hour');
    host.append(slider,readout);
    function show(index) {
      const i=Math.max(0,Math.min(rows.length-1,index));
      if (eventTime===rows[i].at && readout.childElementCount) return;
      eventTime=rows[i].at;
      slider.value=i;
      g.show(i);
      const title=when(rows[i].at)+' MT · '+(rows[i].during?'During':'Context');
      readout.replaceChildren(elt('b',title));
      const labels=[title];
      for (const [j,line] of lines.entries()) {
        const p=line.values[i];
        const saved=j && !airport(keys[j-1]);
        const text=line.name+' '+(p?fmt(p.v,field)+' '+u+' · '+(saved?'saved ':'')+when(p.stamp):'—');
        const item=elt('span',text);
        item.style.borderColor=line.color;
        readout.append(item);
        labels.push(text);
      }
      slider.setAttribute('aria-valuetext',labels.join(', '));
    }
    slider.oninput=()=>show(+slider.value);
    g.plot.onpointermove=g.plot.onpointerdown=e=>show(g.index(e));
    const first=rows.findIndex(r=>r.during && r.point);
    const prior=rows.findIndex(r=>r.at===eventTime);
    if (prior<0 && eventTime!=null) announceChange('The selected hour is unavailable. Showing the start of the episode.');
    show(prior>=0?prior:first<0?rows.length-1:first);
  }

  function replay() {
    const e=events[+el('episode').value];
    if (!e) return;
    const key=el('kind').value, field=el('field').value, before=el('cut').value==='before';
    const id=key+'-'+e.first;
    if (eventKey!==id) eventTime=null;
    eventKey=id;
    const rows=Micro.replay(db,e,field,before);
    const keys=Object.keys(sources).filter(k=>rows.some(r=>r.values[k]));
    const host=el('results'), intro=el('event-intro');
    const units={pressure:'hPa',temp:'°F',rain:'in',wind:'mph',gust:'mph',change:'°F'};
    const label=key==='change'||key==='pressure'?'Largest change':rules[key][4]==='low'?'Lowest':'Highest';
    const expanded=openSections(intro);
    intro.replaceChildren(elt('h2',when(e.start)+' – '+when(e.end)+' MT'),
      note(`${label} · ${fmt(e.peak,key==='rain'?'rain_in':key)} ${units[rules[key][1]]} at ${when(e.peakAt)} MT · ${e.n} qualifying samples. `+
        (key==='gust' || key==='pressure'?'This replay shows related measurements. The event sensor has no comparable forecast.':'')));
    const stream=rules[key][1];
    const readings=db.signals[stream].filter(p=>p[0]>=e.first && p[0]<=e.end);
    const details=elt('details',null,'cl-notes');
    details.id='readings-'+id;
    details.open=expanded.has(details.id);
    details.append(elt('summary','See the qualifying readings'));
    reportTable(details,'Episode samples',['Measured at · MT','Interval start','Value · '+units[stream]],
      readings.map(([t,v,a])=>[when(t),a?when(a):'—',fmt(v,key==='rain'?'rain_in':key)]));
    intro.append(details);
    const selected=el('lines').value;
    const visible=keys.filter(k=>selected==='all' || (selected==='obs' ? airport(k) :
      selected==='town' ? !airport(k) && !['local','adaptive','v2'].includes(k) : ['nws','local','adaptive','v2'].includes(k)));
    redraw=()=>{
      chart(rows,visible,field);
      if (!visible.length && selected!=='all') el('chart').append(note('No pairs for this group. Showing available station values.'));
      if (visible.length && rows.some(r=>r.during)) el('chart').append(note('Shading marks targets during the episode. The table includes all sources.'));
    };
    redraw();
    host.replaceChildren();
    if (!keys.length) {
      host.append(note('No regional or saved forecast pairs for these hours and this cutoff. Missing values are never filled.'));
      return;
    }
    function errors(k,during) {
      const pairs=rows.filter(r=>r.values[k] && (during?r.during:r.prior));
      if (!pairs.length) return '—';
      const v=pairs.reduce((sum,r)=>sum+Math.abs(r.point[1]-r.values[k][1]),0)/pairs.length;
      return fmt(v,field)+' · '+pairs.length+' h';
    }
    const kind=k=>airport(k)?'Observation':['local','adaptive','v2'].includes(k)?'Experimental':'Town forecast';
    reportTable(host,'Absolute differences from station by episode phase',
      ['Source','Type','Before · '+unit(field),'During · '+unit(field)],
      keys.map(k=>[name(k),kind(k),errors(k,false),errors(k,true)]));
    host.append(note('Mean absolute difference from Ecowitt · paired hours. Each source has its own sample. Short episodes can fall between hourly targets. Rain comparisons require a full hour in one phase.'));
    for (const [test,msg] of [[airport,'No airport pairs.'],[k=>kind(k)==='Town forecast','No town forecast pairs.'],
      [k=>kind(k)==='Experimental','No saved Barefoot pairs.']]) {
      if (!keys.some(test)) host.append(note(msg));
    }
  }

  function detect() {
    const kind=el('kind').value,limit=el('limit'),select=el('episode');
    const previous=select.value!==''?events?.[+select.value]?.first:null;
    select.replaceChildren();
    events=limit.checkValidity()?Micro.episodes(db.signals,kind,+limit.value):[];
    for (const [i,e] of events.entries()) {
      select.add(new Option(when(e.first)+' · '+e.n+' readings',i));
      if (e.first===previous) select.value=i;
    }
    let timeline=byId('event-timeline');
    if (!timeline) {timeline=elt('div',null,'event-timeline');timeline.id='event-timeline';select.closest('.tools').after(timeline);}
    const expanded=openSections(timeline);
    timeline.replaceChildren();
    if (previous!=null && events.length && !events.some(e=>e.first===previous))
      announceChange('That episode is unavailable. Showing the first matching episode.');
    for (const [i,e] of events.entries()) {
      const title=kind==='change'?(e.peak>0?'Rapid warming':'Rapid cooling'):rules[kind][0];
      const unit=['change','freeze','heat','cold'].includes(kind)?'°F':kind==='pressure'?' hPa':kind==='rain'?' in':' mph';
      const card=elt('details'), summary=elt('summary',title+' · '+when(e.first)+' · peak '+value(e.peak)+unit+(kind==='change'?'/hour':'')+' · '+e.n+' readings');
      card.id='episode-'+kind+'-'+e.first;
      card.open=expanded.has(card.id);
      card.append(summary,elt('p','First to last qualifying detection: '+Math.round((e.end-e.first)/60)+' minutes. Threshold and data-gap rules determine episode boundaries; this is not the duration of a proven weather system.','guide'));
      const open=elt('button','Explore this episode');open.type='button';open.id=card.id+'-open';open.onclick=()=>{
        select.value=i;replay();
        el('replay').tabIndex=-1;
        el('replay').focus({preventScroll:true});
        el('replay').scrollIntoView({block:'start'});
      };card.append(open);timeline.append(card);
    }
    select.disabled=el('replay').hidden=!events.length;
    const n=db.signals[rules[kind][1]].length;
    const blocks=new Set(events.map(e=>Math.floor(e.first/259200))).size;
    el('count').textContent=!limit.checkValidity()?limit.validationMessage:!n?'No eligible samples for this event type.':
      `${events.length} episodes in ${blocks} three-day blocks · ${n} eligible samples. Episodes can belong to the same weather system.`;
    if (events.length && !byId('events').hidden) replay();
    else {chartWidth=null;redraw=null;}
  }
  function rule() {
    const key=el('kind').value,[,stream,label,limit,mode,field]=rules[key];
    el('limit-label').textContent=label;
    const input=el('limit');
    input.step=stream==='rain'?'0.001':'0.1';
    input.min=stream==='temp'?'-150':input.step;
    input.max=key==='freeze'?'32':stream==='temp'?'160':'300';
    input.value=limit;
    el('field').value=field;
    if (db) detect();
  }
  function setup() {
    const controls=el('profile').querySelector('.tools').cloneNode(true);
    for (const select of controls.querySelectorAll('select')) select.id=select.id.replace('mc-','patterns-');
    patterns('profile').prepend(controls);
    for (const p of el('method').querySelectorAll('p:not([id])')) patterns('method').append(p.cloneNode(true));
    for (const k of Object.keys(sources))
      (airport(k)?el:patterns)('peer').add(new Option(airport(k)?k+' · observed':k==='local'?name(k)+' · experimental':name(k),k));
    for (const [k,row] of Object.entries(rules)) el('kind').add(new Option(row[0],k));
    for (const [k,row] of Object.entries(fields)) {
      el('field').add(new Option(row.join(' · '),k));
      for (const control of [el,patterns]) control('insight').add(new Option(row[0],k));
    }
    for (const control of [el,patterns]) {
      for (const id of ['peer','filter','season','insight']) control(id).onchange=()=>profile(control);
    }
    el('kind').onchange=rule;
    el('limit').oninput=detect;
    for (const id of ['cut','episode','field','lines']) el(id).onchange=replay;
    patterns('retry').onclick=el('retry').onclick=()=>{loaded=Symbol();load(currentStatus?.published_at);};
    rule();
  }
  let requestedEvent;
  function inspect(key,at) {
    requestedEvent={key,at};
    if (!db || loading) return;
    requestedEvent=null;
    const match=Micro.episodes(db.signals,key,rules[key][3]).findIndex(e=>e.first<=at && e.end>=at);
    if (match<0) {
      announceChange('That event is outside the available replay. Its summary remains in the Weather journal.');
      return;
    }
    el('episode').value='';
    el('kind').value=key;
    rule();
    el('episode').value=match;
    replay();
  }
  async function load(published) {
    if (loading) {pending=published;return;}
    if (db && loaded===published) {
      if (!byId('events').hidden && chartWidth!==el('chart').clientWidth) replay();
      return;
    }
    loading=true;
    pending=published;
    const msg=el('message');
    if (!db) msg.textContent='Loading station history…';
    patterns('message').textContent=msg.textContent;
    patterns('retry').hidden=el('retry').hidden=true;
    try {
      const raw=await json('./data/microclimate.json');
      if (olderSnapshot(raw.asOf,db?.asOf)) throw Error('Older archive');
      if (raw.version!=='micro-1.0' || !raw.asOf || raw.asOf>nowSeconds()+300 || !Array.isArray(raw.hours))
        throw Error('Invalid archive');
      const q=raw.coverage;
      if (!q || !Array.isArray(raw.monitor) || !Object.values(rules).every(rule=>Array.isArray(raw.signals?.[rule[1]])))
        throw Error('Incomplete archive');
      if (!db) {
        for (const control of [el,patterns]) {
          const first=[...control('peer').options].find(option=>raw.hours.some(h=>Micro.pick(h[2].temperature_f,option.value)));
          if (first) control('peer').value=first.value;
        }
      }
      keepView(()=>{
        db=raw;
        patterns('profile').hidden=el('profile').hidden=el('events').hidden=false;
        profile(el);
        profile(patterns);
        watch();
        detect();
        const stale=nowSeconds()-db.asOf>3600?'Stale archive · ':'';
        msg.textContent=stale+(q.first?span(q.first,db.asOf):'No observations in the past 90 days.');
        const coverage=q.first?
          `${span(q.first,db.asOf)} · ${q.complete} of ${q.days} sampled dates at least 80% complete · ${q.occupied} / ${q.expected} quarter hours · ${q.recovered} recovered readings · ${q.stuck} repeat flags · ${db.version}`:
          'No observations in the past 90 days.';
        for (const id of ['mc-coverage','patterns-coverage','event-coverage']) byId(id).textContent=coverage;
        patterns('message').textContent=msg.textContent;
        loaded=published;
      });
    } catch {
      msg.textContent=db?'Update failed. Showing history from '+when(db.asOf)+' MT.':'History unavailable. The weather journal is separate.';
      patterns('message').textContent=msg.textContent;
      patterns('retry').hidden=el('retry').hidden=false;
    } finally {
      loading=false;
      if (pending!==published) load(pending);
      else if (requestedEvent && loaded===published) inspect(requestedEvent.key,requestedEvent.at);
    }
  }
  return {setup,load,inspect,resize:()=>redraw?.()};
})();
