'use strict';

// Dates in this file are Denver civil dates. Never average averages across unequal cohorts.
const Journal = (() => {
  const kinds = {
    chill:['Near freezing','weather'], heat:['Hot conditions','weather'],
    warming:['Rapid warming','weather'], cooling:['Rapid cooling','weather'],
    overnight:['Overnight cooling','weather'], departure:['Departure from normal','climate'],
    regional:['Regional temperature contrast','regional'], windGap:['Recurring wind difference','regional','wind_mph'],
    wind:['Strong wind','weather','wind_mph'], gust:['Strong gust','weather','gust_mph'],
    rain:['Hourly rain estimate','weather','rain_in'], gauge:['Daily gauge reading','weather','rain_in'],
    clock:['Missing gust times','quality','gust_mph'], repeat:['Repeated temperature','quality'],
    close:['Small forecast misses','forecast'], miss:['Large forecast misses','forecast'],
    bias:['Consistent forecast bias','forecast'], shift:['Weekly forecast change','forecast'],
  };
  const lead=n=>['0–1','1–3','3–6'][n]+' h';
  const range=(a,b)=>a===b?a:a+' – '+b;
  const span=e=>range(dayKey(e.start),dayKey(e.end));
  const scores=e=>'Barefoot '+scoreText(e.adaptive)+'°F · NWS '+scoreText(e.nws)+'°F · persistence '+scoreText(e.last)+'°F';
  const field=e=>kinds[e.kind][2] || 'temperature_f';
  const category=e=>kinds[e.kind][1];
  function describe(e) {
    const v=e.value, magnitude=value(Math.abs(v)), stamp=when(e.at ?? e.end)+' MT';
    let [title]=kinds[e.kind], text;
    switch (e.kind) {
      case 'chill':
        if (v<=32) title=v<=15?'Cold spell':'Freezing air';
        text='The station reached '+value(v)+'°F at '+stamp+' during a stretch at or below 36°F.';
        break;
      case 'heat': text='Temperatures reached '+value(v)+'°F at '+stamp+'.';break;
      case 'warming': case 'cooling':
        text='Temperature '+(v>0?'rose ':'fell ')+magnitude+'°F in '+Math.round((e.at-e.before)/60)+' minutes ending '+stamp+'.';
        break;
      case 'overnight':
        text='From '+when(e.start)+' to '+stamp+', the temperature fell '+magnitude+'°F from '+value(e.first)+'°F to '+value(e.last)+'°F.';
        break;
      case 'departure':
        title=v>0?'Warmer than the regional normal':'Colder than the regional normal';
        text=span(e)+' · The midpoint of the high and low was '+magnitude+'°F '+(v>0?'above':'below')+' Brighton’s daily normal.';
        break;
      case 'wind': case 'gust':
        text=(e.kind==='wind'?'Wind speed':'A gust')+' reached '+value(v)+' mph at '+stamp+'.';break;
      case 'rain':text='The warm-hour gauge estimate was '+value(v,2)+' in for the hour ending '+stamp+'.';break;
      case 'gauge':text='The daily gauge read '+value(v,2)+' in at '+stamp+'. Melt may be included.';break;
      case 'regional':
        text='Ecowitt was '+magnitude+'°F '+(v>0?'warmer':'cooler')+' than '+e.source+' at '+when(e.localAt)+' MT. One matched pair.';
        break;
      case 'windGap':
        text=span(e)+' · Ecowitt wind was '+magnitude+' mph '+(v>0?'faster':'slower')+' at the median of '+e.n+' paired differences with '+e.source+'.';
        break;
      case 'clock':text=span(e)+' · '+v+' gust readings lacked sensor times after clock support began. These readings are excluded.';break;
      case 'repeat':text=span(e)+' · '+v+' readings flagged after six hours of identical temperatures. A repeat alone cannot establish sensor failure.';break;
      default: {
        const metric=e.kind==='bias'?'Barefoot ran '+magnitude+'°F '+(v>0?'warm':'cold')+' on average':
          e.kind==='shift'?'Barefoot’s average miss changed from '+scoreText(e.previous)+'°F the week before to '+scoreText(e.adaptive)+'°F':
          'Barefoot missed by '+scoreText(e.adaptive)+'°F on average';
        text=span(e)+' · '+lead(e.lead)+' ahead · '+metric+' across '+e.n+' strict matches.';
      }
    }
    return [title,text];
  }
  const sum=(items,f)=>items.reduce((total,d)=>total+f(d),0);
  function aggregate(days) {
    const complete=days.filter(d=>Number.isFinite(d.mean));
    const gauges=days.filter(d=>Number.isFinite(d.rain));
    const deltas=days.filter(d=>Number.isFinite(d.delta));
    const peers=new Map(), groups=new Map();
    for (const d of days) {
      for (const [site,metric,n,diff] of d.peers) {
        const key=site+metric;
        const p=peers.get(key) || {site,metric,n:0,total:0,days:0};
        p.total+=diff*n;
        p.n+=n;
        p.days++;
        peers.set(key,p);
      }
      for (const [lead,n,bias,adaptive,nws,last] of d.scores) {
        const p=groups.get(lead) || {lead,n:0,days:0,bias:0,adaptive:0,nws:0,last:0};
        for (const [key,v] of Object.entries({bias,adaptive,nws,last})) p[key]+=n*v;
        p.n+=n;
        p.days++;
        groups.set(lead,p);
      }
    }
    const forecasts=[...groups.values()].sort((a,b)=>a.lead-b.lead);
    for (const p of forecasts) for (const k of ['bias','adaptive','nws','last']) p[k]/=p.n;
    return {complete,forecasts,peers:[...peers.values()],gauges,n:sum(days,d=>d.n),
      rain:sum(gauges,d=>d.rain),mean:complete.length?sum(complete,d=>d.mean)/complete.length:null,
      delta:deltas.length?sum(deltas,d=>d.delta)/deltas.length:null,normalDays:deltas.length,
      nw:sum(days,d=>d.nw),wind:sum(days,d=>(d.wind || 0)*d.nw),ng:sum(days,d=>d.ng)};
  }
  const forecastId=id=>kinds[id.split('-')[0]]?.[1]==='forecast';
  const href=e=>(category(e)==='forecast'?'#forecast-performance/':'#insights/')+e.id;
  return {category,field,describe,lead,range,scores,aggregate,forecastId,href};
})();

// One published archive, with independent filters and selected periods for the two views.
let journalRequest, latestJournalTime;
function journalData(timestamp,force) {
  if (force || !journalRequest || journalRequest.timestamp!==timestamp) {
    const promise=json('./data/insights.json').then(data=>{
      if (!Array.isArray(data.days) || !Array.isArray(data.events) || !Number.isFinite(data.asOf) ||
          olderSnapshot(data.asOf,latestJournalTime)) throw Error();
      latestJournalTime=data.asOf;
      return data;
    }).catch(error=>{
      if (journalRequest?.promise===promise) journalRequest=null;
      throw error;
    });
    journalRequest={timestamp,promise};
  }
  return journalRequest.promise;
}
function journalPanel(performance) {
  const prefix=performance?'perf-':'in-';
  const el=id=>byId(prefix+id);
  const get=id=>el(id)?.value || '';
  const filters=performance?['grain','from','to']:['grain','from','to','field','category'];
  const visible=()=>performance ? !byId('lab').hidden && !byId('lab-experiments').hidden :
    !byId('history').hidden && !byId('insights').hidden;
  const {category,field,describe,lead,range,scores,aggregate}=Journal;
  let db, loaded, loading, wanted, chosen='', pending='', request=0, follow=true;
  const paragraph=text=>elt('p',text);
  const dayLabel=key=>new Date(key).toLocaleDateString('en-US',{timeZone:'UTC',month:'short',day:'numeric',year:'numeric'});
  const periodLabel=(start,grain)=>{
    if (grain==='month') return new Date(start).toLocaleDateString('en-US',{timeZone:'UTC',month:'long',year:'numeric'});
    return (grain==='week'?'Week of ':'')+dayLabel(start);
  };
  const daysBetween=(from,to)=>1+Math.round((Date.parse(to)-Date.parse(from))/86400000);
  function block(label) {
    const group=elt('div');
    group.append(elt('h4',label));
    return group;
  }
  function summary(days,from,to,whole) {
    const total=daysBetween(from,to), s=aggregate(days);
    const host=el('summary'), daily=get('grain')==='day';
    const complete=s.complete.length;
    const full=complete===total && whole;
    const heading=elt('h3',range(dayLabel(from),dayLabel(to)));
    const coverage=daily?s.n+' / '+days[0].expected+' temperature intervals':
      complete+' / '+total+' days with representative temperatures · '+days.length+' dates sampled';
    heading.append(elt('span',full?'Temperature coverage met':'Partial period','in-badge'));
    if (daily && !full) heading.lastChild.textContent='Partial day';
    host.append(heading,elt('p',coverage+(whole?'':' · dates clipped to filter'),'guide'));
    const weather=block('Station weather');
    if (complete) {
      const high=Math.max(...s.complete.map(d=>d.high)), low=Math.min(...s.complete.map(d=>d.low));
      weather.append(paragraph((daily?'High ':'Highest sampled ')+value(high)+'°F · '+(daily?'Low ':'lowest ')+value(low)+'°F · mean '+value(s.mean)+'°F'+
        (daily?'':' across qualifying dates')+'.'));
    } else weather.append(paragraph('High, low and mean withheld until a finished day meets the coverage checks.'));
    if (s.normalDays) weather.append(paragraph('High–low midpoint vs. Brighton normal · '+signed(s.delta)+'°F'+(daily?'':' on average over '+s.normalDays+' dates')+'.'));
    if (s.nw) weather.append(paragraph('Wind averaged '+value(s.wind/s.nw)+' mph over '+s.nw+' intervals.'+
      (s.ng?' Highest sampled gust '+value(Math.max(...days.filter(d=>d.ng).map(d=>d.gust)))+' mph across '+s.ng+' intervals.':' No time-qualified gusts.')));
    if (daily && days[0].missing) weather.append(paragraph(days[0].missing+' gust readings excluded for missing times.'));
    weather.append(paragraph(s.gauges.length?'Closing gauge estimate · '+value(s.rain,2)+' in across '+s.gauges.length+' / '+total+' days. May include melt.':'No eligible closing gauge reading.'));
    const grid=elt('div',null,'in-grid');
    grid.append(weather);
    if (s.peers.length) {
      const nearby=block('Ecowitt minus nearby stations');
      for (const p of s.peers.filter(p=>p.metric==='temperature_f')) nearby.append(
        paragraph(p.site+' · '+signed(p.total/p.n)+'°F on average across '+p.n+' paired hours'+(daily?'':' on '+p.days+' dates')+'.'));
      const wind=s.peers.filter(p=>p.metric==='wind_mph');
      if (wind.length) {
        const more=elt('details');
        more.id='in-wind';
        more.append(elt('summary','Wind differences'));
        for (const p of wind) more.append(paragraph(p.site+' · '+signed(p.total/p.n)+' mph on average over '+p.n+' pairs on '+p.days+' dates.'));
        nearby.append(more);
      }
      grid.append(nearby);
    }
    host.append(grid);
  }
  function scoresForPeriod(days,from,to) {
    const host=el('summary'), s=aggregate(days);
    host.append(elt('h3',range(dayLabel(from),dayLabel(to))));
    if (!s.forecasts.length) host.append(paragraph('No strict temperature matches for this period.'));
    if (s.forecasts.length) {
      const group=elt('details',null,'cl-notes');
      group.id='in-forecast';
      group.append(elt('summary','Forecast performance · strict temperature matches'),paragraph(
        'Average absolute miss for the same target hours. These small samples do not establish a trend.'));
      for (const p of s.forecasts) {
        const row=paragraph(lead(p.lead)+' ahead · '+p.n+' hours on '+p.days+' dates · '+scores(p)+'. ');
        verificationLink(row,p.lead,from,to);
        group.append(row);
      }
      host.append(group);
    }
  }

  function link(host,label,href,action,id) {
    const item=elt('a',label);
    item.href=href;
    item.dataset.focus=id;
    if (action) item.onclick=action;
    host.append(item);
  }
  function verificationLink(host,horizon,from,to) {
    if (from>=dayKey(db.asOf-89*86400)) link(host,'Review matches →','#verification',
      ()=>verificationView.inspect(horizon,from,to),'verify-'+host.parentElement?.id+horizon+from);
  }
  function related(host,e) {
    const from=dayKey(e.start), to=dayKey(e.end);
    if (category(e)==='forecast') return verificationLink(host,e.lead,from,to);
    if (e.kind==='departure' || e.kind==='gauge') {
      link(host,'See the daily record →','#climate',()=>climateView.inspect(from,e.kind==='gauge'?'rain':'mean'),'cl-'+e.id);
    } else if (category(e)==='regional' && e.start>=db.asOf-29*86400) {
      link(host,'Compare station traces →','#station-log',()=>{
        archiveSources.clear();
        archiveSources.add('Ecowitt');
        archiveSources.add(e.source);
        for (const [key,v] of Object.entries({mode:'comparison',field:field(e),range:'custom',from,to}))
          byId('history-'+key).value=v;
        inspected['history-comparison']=e.at ?? e.end;
      },'pair-'+e.id);
    } else if (e.start>=db.asOf-89*86400 && e.at && category(e)==='weather' && !(e.kind==='chill' && e.value>32)) {
      const key=({warming:'change',cooling:'change',chill:'freeze'})[e.kind] || e.kind;
      link(host,'Replay this event →','#events',()=>microView.inspect(key,e.at),'episode-'+e.id);
    } else if (e.start>=db.asOf-29*86400 && category(e)!=='regional') {
      link(host,'Review station readings →','#station-log',()=>{
        for (const [key,v] of Object.entries({mode:'station',field:field(e),range:'custom',from,to})) byId('history-'+key).value=v;
        inspected.history=Math.floor((e.at ?? e.end)/900)*900;
      },'raw-'+e.id);
    }
  }
  function evidence(e) {
    const [heading,text]=describe(e);
    const card=elt('article');
    card.append(elt('h4',heading),paragraph(text));
    const d=elt('details');
    d.id='evidence-'+e.id;
    d.append(elt('summary','Evidence · '+range(when(e.start),when(e.end))+' MT'));
    let note=e.n+' qualifying samples. Gaps over 30 minutes split episodes. Conditions between reports are unknown.';
    if (e.kind==='departure') note='Local high '+value(e.high)+'°F and low '+value(e.low)+'°F vs. Brighton 3 SE normal '+value(e.normal)+'°F ('+e.years+' contributing years). This is a regional reference.';
    if (e.kind==='regional') note='Largest of '+e.n+' matched hours. Ecowitt '+value(e.local)+'°F at '+when(e.localAt)+' and '+e.source+' '+value(e.peer)+'°F at '+when(e.peerAt)+' MT. This does not establish a recurring difference.';
    if (e.kind==='windGap') note=e.same+' of '+e.n+' hours across '+e.days+' dates agreed in direction. Exposure and averaging can differ.';
    if (e.kind==='overnight') note=e.n+' occupied quarter hours from 8 pm to 6 am. Change uses the first and last available readings.';
    if (e.kind==='gauge') note=e.n+' counter readings. The final reading is an estimate through the reported time, not a measure of snowfall.';
    if (e.kind==='rain') note=e.n+' qualifying warm hours. Peak hour began at '+when(e.before)+' MT. This is a counter estimate.';
    if (category(e)==='quality') note=e.value+' flags across '+e.n+' reports. Flags do not establish the cause.';
    if (category(e)==='forecast') note='Mean absolute miss over '+e.n+' common hours on '+e.days+' dates · '+scores(e)+'. Signed Barefoot error '+signed(e.bias)+'°F.'+
      (e.same?' '+e.same+' errors agreed in sign.':'')+(e.previousN?' Earlier week had '+e.previousN+' hours across '+e.previousDays+' dates. Weather and sample composition can differ.':'');
    d.append(paragraph(note),paragraph('Across the dates covered · '+e.day_n+' / '+e.day_expected+' temperature intervals · '+e.day_recovered+' recovered reports · '+e.day_repeats+' temperature repeat flags · '+e.day_missing+' gusts excluded for missing times.'));
    if (e.progress.length>1) {
      const steps=elt('ol');
      const unit=({temperature_f:'°F',wind_mph:' mph',gust_mph:' mph',rain_in:' in'})[field(e)];
      for (const [generated,end,v] of e.progress) steps.append(elt('li',when(generated)+' MT · through '+when(end)+' · '+value(v,2)+(category(e)==='quality'?' flags':unit)));
      d.append(elt('h5','Recorded updates'),steps);
    }
    d.append(elt('p','Journal v'+e.method+' · first recorded '+when(e.generated)+' · last revised '+when(e.changed)+' MT.','guide'));
    link(d,'Link to evidence',Journal.href(e),null,'perma-'+e.id);
    related(d,e);
    card.append(d);
    return card;
  }

  function render() {
    if (!db) return;
    const old=new Set([...openSections(el('summary')),...openSections(el('results'))]);
    el('summary').replaceChildren();
    el('results').replaceChildren();
    el('nav').hidden=true;
    const msg=el('message'), grain=get('grain'), cat=get('category'), metric=get('field');
    const from=get('from'), to=get('to');
    const stale=db.analyzed && nowSeconds()-db.analyzed>3600?'Last analyzed '+when(db.analyzed)+' MT. ':'';
    if (from && to && from>to) {
      msg.textContent='Choose a start date on or before the end date.';
      return;
    }
    const matches=db.events.filter(e=>(category(e)==='forecast')===performance && (!cat || category(e)===cat) && (!metric || field(e)===metric)
      && (!from || dayKey(e.end)>=from) && (!to || dayKey(e.start)<=to));
    const periods=new Map();
    for (const d of db.days) {
      if ((from && d.date<from) || (to && d.date>to)) continue;
      const [start,end]=Climate.period(d.date,grain);
      if (!periods.has(start)) periods.set(start,{start,end,days:[],events:[]});
      periods.get(start).days.push(d);
    }
    const options=[];
    for (const p of periods.values()) {
      p.events=matches.filter(e=>dayKey(e.end)>=p.start && dayKey(e.start)<=p.end);
      if ((cat || metric) && !p.events.length) continue;
      options.push(new Option(periodLabel(p.start,grain),p.start));
    }
    if (!options.length) {
      msg.textContent=stale+(db.days.length?'No matching entries in this date range.':'No journal entries have been recorded yet.');
      return;
    }
    let fallback='';
    const desired=chosen && Climate.period(chosen,grain)[0];
    if (!desired || !options.some(o=>o.value===desired)) {
      if (desired) fallback='Selected period unavailable. Showing the latest match. ';
      chosen=options.at(-1).value;
    }
    const p=periods.get(Climate.period(chosen,grain)[0]);
    const a=from>p.start?from:p.start, b=to && to<p.end?to:p.end;
    el('nav').hidden=false;
    const select=el('period');
    select.replaceChildren(...options);
    select.value=p.start;
    el('prev').disabled=select.selectedIndex===0;
    el('next').disabled=select.selectedIndex===options.length-1;
    msg.textContent=stale+fallback+matches.length+(matches.length===1?' finding':' findings')+' in range · '+p.events.length+' in this period.'+(performance?'':' Filters narrow findings. Summaries cover all measurements.');
    if (performance) scoresForPeriod(p.days,a,b);
    else summary(p.days,a,b,p.start===a && p.end===b);
    const host=el('results');
    host.append(elt('h3','Findings'));
    if (!p.events.length) host.append(paragraph('No events met the evidence thresholds for this period.'));
    const older=elt('details',null,'cl-notes');
    older.id=prefix+'older-'+p.start;
    older.append(elt('summary','Earlier findings ('+(p.events.length-5)+')'));
    p.events.forEach((e,i)=>(i<5?host:older).append(evidence(e)));
    if (p.events.length>5) host.append(older);
    restoreSections(host,old);
    restoreSections(el('summary'),old);
  }

  function clear() {
    for (const id of filters) el(id).value='';
    el('grain').value='day';
    chosen='';
    follow=true;
    pending='';
  }
  function show() {
    if (!pending || !db || !visible()) return;
    const target=db.events.find(e=>e.id===pending);
    if (!target) {
      el('message').textContent='That finding is unavailable in this snapshot. Try refreshing the journal.';
      pending='';
      return;
    }
    clear();
    chosen=dayKey(target.end);
    follow=false;
    render();
    const details=byId('evidence-'+target.id);
    if (details) {
      if (details.parentElement.closest('details')) details.parentElement.closest('details').open=true;
      details.open=true;
      requestAnimationFrame(()=>{
        if (!details.isConnected || !visible()) return;
        details.querySelector('summary').focus({preventScroll:true});
        details.parentElement.scrollIntoView({block:'center'});
      });
    }
  }
  function open(id) {
    pending=id;
    if (!loading && db && loaded===currentStatus?.published_at) show();
  }
  async function load(timestamp,force=false) {
    if (!force && ((loading && wanted===timestamp) || (db && loaded===timestamp))) {
      if (!loading && pending) show();
      return;
    }
    const seq=++request;
    wanted=timestamp;
    loading=true;
    el('retry').hidden=true;
    if (!db) el('message').textContent=performance?'Loading forecast performance…':'Loading the journal…';
    try {
      const data=await journalData(timestamp,force);
      if (seq!==request) return;
      db=data;
      loaded=timestamp;
      if (follow) chosen='';
      keepView(render);
      show();
    } catch {
      if (seq!==request) return;
      el('message').textContent=db?'Could not refresh. Showing the journal analyzed '+when(db.analyzed)+' MT.':
        performance?'Forecast performance unavailable. Please try again.':'Journal unavailable. Please try again.';
      el('retry').hidden=false;
    } finally {
      if (seq===request) loading=false;
    }
  }
  function setup() {
    el('retry').onclick=()=>load(currentStatus?.published_at,true);
    el('reset').onclick=()=>{clear();render();};
    for (const id of filters) el(id).onchange=()=>{
      pending='';
      follow=false;
      render();
    };
    el('period').onchange=()=>{
      follow=false;
      chosen=get('period');
      render();
    };
    for (const [key,diff] of [['prev',-1],['next',1]]) el(key).onclick=()=>{
      el('period').selectedIndex+=diff;
      el('period').onchange();
    };
  }
  return {setup,load,open};
}
const insightView=journalPanel(false);
const performanceView=journalPanel(true);
