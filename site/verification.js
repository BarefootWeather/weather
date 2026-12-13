'use strict';

// Statistical functions have no DOM or fetch dependency.
const verificationStats = (() => {
  const mean = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : null;
  const quantile = (sorted, p) => {
    if (!sorted.length) return null;
    const i = p*(sorted.length-1), j = Math.floor(i);
    return sorted[j] + (sorted[Math.ceil(i)]-sorted[j])*(i-j);
  };
  const error = (f,o,circular) => circular ? ((f-o+540)%360)-180 : f-o;
  const skill = (loss,ref) => Number.isFinite(loss) && ref>0 ? 1-loss/ref : null;

  function compareRain(a,b) {
    // Only use this order for eligible cohorts. Missing scores and wet
    // errors sort last and must never be coerced to numeric zero.
    const score=s=>Number.isFinite(s.score)?s.score:-1;
    const wet=s=>Number.isFinite(s.wet)?s.wet:Number.MAX_VALUE;
    return score(b)-score(a) || wet(a)-wet(b) || a.id.localeCompare(b.id);
  }

  function profile(rows,id,field) {
    const circular = field==='wind_direction_deg';
    const errors = rows.map(r=>error(r.pairs[id][1],r.actual,circular));
    const abs = errors.map(Math.abs).sort((a,b)=>a-b);
    let bias=mean(errors);
    if (circular && rows.length) {
      const x=mean(errors.map(d=>Math.cos(d*Math.PI/180)));
      const y=mean(errors.map(d=>Math.sin(d*Math.PI/180)));
      bias=Math.hypot(x,y)<1e-9 ? null : Math.atan2(y,x)*180/Math.PI;
    }
    const mae=mean(abs), mse=mean(errors.map(x=>x*x));
    const result={id,n:rows.length,errors,bias,mae,rmse:mse==null?null:Math.sqrt(mse),
      median:quantile(abs,.5),p90:quantile(abs,.9),p95:quantile(abs,.95),
      score:field==='pop'?mse:mae};
    if (field==='rain_in') {
      let hits=0,misses=0,falseAlarms=0;
      const wet=[];
      rows.forEach((r,i)=>{
        const predicted=r.pairs[id][1]>=.01;
        if (r.actual>=.01) {
          wet.push(Math.abs(errors[i]));
          if (predicted) hits++; else misses++;
        } else if (predicted) falseAlarms++;
      });
      const events=hits+misses+falseAlarms;
      Object.assign(result,{hits,misses,falseAlarms,wet:mean(wet),score:events?hits/events:null});
    }
    // A bound pair is usable only with a pre-issued nominal probability.
    const intervals=new Map();
    for (const r of rows) {
      const interval=r.pairs[id][3];
      if (!interval || circular || field==='pop') continue;
      const [level,lo,hi]=interval;
      if (![level,lo,hi].every(Number.isFinite) || !(level>0 && level<1 && lo<=hi)) continue;
      if (!intervals.has(level)) intervals.set(level,[]);
      intervals.get(level).push(Number(lo<=r.actual && r.actual<=hi));
    }
    result.coverage=[...intervals].map(([level,h])=>({level,n:h.length,rate:mean(h)}));
    return result;
  }

  function cohort(records,lead,ids) {
    const rows=[],counts=Object.fromEntries(ids.map(id=>[id,0]));
    for (const [at,sensor,actual,q,,,rain,groups] of records) {
      const pairs=groups[lead] || {};
      for (const id of ids) if (pairs[id]) counts[id]++;
      if (ids.length && ids.every(id=>pairs[id])) rows.push({at,sensor,actual,q,rain,pairs});
    }
    return {rows,counts};
  }

  // Resample fixed, non-overlapping UTC blocks, preserving paired differences and cluster sizes.
  function pairedInterval(rows,a,b) {
    const groups=new Map();
    rows.forEach(({at},i)=>{
      const key=Math.floor(at/259200);
      if (!groups.has(key)) groups.set(key,[0,0]);
      const block=groups.get(key);
      block[0]+=Math.abs(a[i])-Math.abs(b[i]);
      block[1]++;
    });
    const blocks=[...groups.values()];
    if (blocks.length<12 || rows.length<168) return null;
    let seed=43751;
    const samples=[];
    for (let rep=0;rep<1000;rep++) {
      let sum=0,n=0;
      for (let i=0;i<blocks.length;i++) {
        seed=(Math.imul(1664525,seed)+1013904223)>>>0;
        const [total,size]=blocks[Math.floor(seed/4294967296*blocks.length)];
        sum+=total;
        n+=size;
      }
      samples.push(sum/n);
    }
    samples.sort((x,y)=>x-y);
    return [quantile(samples,.025),quantile(samples,.975)];
  }

  function episodes(records) {
    // Six confirmed consecutive dry hours are required to split wet events.
    const events=new Map();
    let previous=null, dry=0, event=0;
    for (const [at,,,,,,rain] of records) {
      if (previous!==at-3600 || rain==null) dry=0;
      if (rain>=.01) {
        if (!event || dry>=6) event++;
        events.set(at,event);
        dry=0;
      } else if (Number.isFinite(rain)) dry++;
      previous=at;
    }
    return events;
  }
  return {profile,cohort,skill,pairedInterval,episodes,error,compareRain};
})();
if (typeof module!=='undefined') module.exports=verificationStats;

const verificationView = (() => {
  const {profile,cohort,skill,pairedInterval,episodes}=verificationStats;
  const fields={
    temperature_f:['Temperature','°F'], dew_point_f:['Dew point','°F'],
    humidity_pct:['Humidity','pp'], wind_mph:['Wind speed','mph'],
    wind_direction_deg:['Wind direction','°'], rain_in:['Hourly rainfall','in'], pop:['Rain probability','%']
  };
  const labels={nws:'NWS',hrrr:'NOAA HRRR',gfs:'NOAA GFS Global',ifs:'ECMWF IFS',blend:'Best Match · blend',
    local:'Bias-corrected NWS',adaptive:'Barefoot Forecast · active',last:'Persistence',normal:'Denver normal'};
  const el=id=>byId('vf-'+id);
  const get=id=>el(id).value;
  const set=(id,v)=>{ el(id).value=v; };
  const fmt=(v,d=2)=>d===2?scoreText(v):Number.isFinite(v)?v.toFixed(d):'—';
  const pct=x=>Number.isFinite(x)?fmt(x*100,1)+'%':'—';
  const note=(host,text)=>host.append(elt('p',text,'guide'));
  const title=(host,text)=>host.append(elt('h2',text));
  const summary=field=>field==='rain_in'?'CSI · higher is better':
    field==='pop'?'Brier score · lower is better':'Average miss · '+fields[field][1];
  let archive,key,seq=0,leads=[],sources=[],events,focusId,replayTime,redraw,advancedOpen=false;
  let preferences={};
  function rememberSources() {
    preferences.ids=[...el('sources').querySelectorAll('input')]
      .filter(box=>box.disabled?box.dataset.chosen==='true':box.checked).map(box=>box.value);
  }
  const leadName=i=>archive.edges[i]+'–'+archive.edges[i+1]+' h';
  function selectField(restore=false) {
    const prior=restore?preferences:{};
    const changed=[];
    const records=archive.fields[get('field')] || [];
    events=episodes(records);
    const available=new Set();
    const horizons=new Set();
    for (const r of records) for (const [lead,pairs] of Object.entries(r[7])) {
      horizons.add(+lead);
      for (const id of Object.keys(pairs)) available.add(id);
    }
    leads=[...horizons].sort((a,b)=>a-b);
    sources=Object.keys(labels).filter(id=>available.has(id));
    el('lead').replaceChildren(...leads.map(i=>new Option(leadName(i),i)));
    if (restore && leads.includes(prior.lead)) set('lead',prior.lead);
    else if (leads.includes(0)) set('lead',0);
    el('lead').disabled=!leads.length;
    const refs=['nws','last','normal','gfs','hrrr','ifs','blend','local','adaptive'].filter(id=>available.has(id));
    el('ref').replaceChildren(...refs.map(id=>new Option(labels[id],id)));
    if (restore && refs.includes(prior.ref)) set('ref',prior.ref);
    if (['rain_in','pop'].includes(get('field')) || !refs.length)
      el('ref').replaceChildren(new Option('Unavailable',''));
    el('ref').disabled=!get('ref');
    const enabled=sources.filter(id=>['adaptive','nws','last'].includes(id));
    if (!enabled.length && sources.length) enabled.push(sources[0]);
    el('sources').replaceChildren(elt('legend','Compare sources'));
    for (const id of sources) {
      const label=elt('label'), input=elt('input');
      input.type='checkbox';
      input.value=id;
      input.id='vf-source-'+id;
      input.checked=(restore && prior.ids && (!prior.ids.length || prior.ids.some(i=>sources.includes(i)))?prior.ids:enabled).includes(id);
      label.append(input,labels[id]);
      el('sources').append(label);
    }
    if (restore) {
      if (prior.lead!=null && !leads.includes(prior.lead)) changed.push('Lead unavailable. '+(leads.length?'Showing '+leadName(+get('lead'))+'.':'No leads available.'));
      if (prior.ref && get('ref')!==prior.ref) changed.push('Reference '+labels[prior.ref]+' unavailable. '+
        (get('ref')?'Using '+labels[get('ref')]+'.':'No reference for this measurement.'));
      const absent=prior.ids?.filter(id=>!sources.includes(id)) || [];
      if (absent.length) changed.push('Sources unavailable here · '+absent.map(id=>labels[id]).join(', ')+
        (sources.length && absent.length===prior.ids.length?'. Showing available starting sources.':'.'));
    } else {
      focusId=null;
      replayTime=null;
      preferences={lead:+get('lead'),ref:get('ref')};
      rememberSources();
    }
    el('change').textContent=changed.join(' ');
  }
  function reset() {
    for (const id of ['season','hour','regime','min','max','wind','quality']) set(id,'');
    const records=Object.values(archive.fields).filter(a=>a.length);
    set('from',records.length?dayKey(Math.min(...records.map(a=>a[0][0]))):'');
    set('to',dayKey(archive.asOf));
    selectField();
    render();
  }
  function subset(records) {
    const [from,to,season,hour,regime,wind,q]=['from','to','season','hour','regime','wind','quality'].map(get);
    const low=el('min').valueAsNumber, high=el('max').valueAsNumber;
    if ((from && to && from>to) || low>high) return null;
    return records.filter(([at,,,quality,t,w,rain])=>{
      const day=dayKey(at);
      if ((from && day<from) || (to && day>to) || (q && quality!==+q)) return false;
      if (hour || season) {
        const local=mountainParts(at);
        if (season && Math.floor(local.month%12/3)!==+season) return false;
        if (hour && Math.floor(local.hour/6)!==+hour) return false;
      }
      if (wind && (w==null || (w<5?0:w<15?1:2)!==+wind)) return false;
      if (Number.isFinite(low) && (t==null || t<low)) return false;
      if (Number.isFinite(high) && (t==null || t>high)) return false;
      return !regime || {wet:rain>=.01,dry:rain!=null && rain<.01,
        cold:t!=null && t<=32,hot:t>=90}[regime];
    });
  }
  function heatmap(host,field,columns,ids) {
    title(host,summary(field));
    note(host,'Select a lead to inspect it. Darker shading means larger misses or lower CSI. Each column uses its own shared hours. Exact forecast ages can differ within a column.');
    const wrap=elt('div',null,'table-scroll');
    scrollRegion(wrap,'Forecast scores by lead');
    const table=elt('table',null,'vf-map');
    table.setAttribute('aria-label','Paired forecast scores by lead time');
    const head=table.createTHead().insertRow();
    head.append(elt('th','Lead'));
    const scores=columns.flatMap(c=>c.stats.map(s=>s.score)).filter(Number.isFinite);
    const ceiling=Math.max(0.001,...scores);
    for (const c of columns) {
      const th=elt('th'), btn=elt('button',leadName(c.i));
      btn.setAttribute('aria-pressed',String(c.i===+get('lead')));
      btn.id='vf-column-'+c.i;
      btn.onclick=()=>{preferences.lead=c.i;set('lead',c.i);keepView(render);};
      th.append(btn);
      head.append(th);
    }
    const body=table.createTBody();
    for (const [j,id] of ids.entries()) {
      const tr=body.insertRow();
      tr.append(elt('th',labels[id]));
      for (const c of columns) {
        const score=c.stats[j].score, cell=tr.insertCell();
        cell.textContent=score==null ? (field==='rain_in' && c.rows.length?'Dry':'—') :
          field==='rain_in'?csiPercent(score):fmt(score,field==='pop'?3:2);
        if (score!=null) cell.style.backgroundColor=`rgba(176,82,43,${.04+.32*(field==='rain_in'?1-score:score/ceiling)})`;
      }
    }
    const foot=table.createTFoot().insertRow();
    foot.append(elt('th','Shared hours'),...columns.map(c=>elt('td',c.rows.length)));
    wrap.append(table);
    host.append(wrap);
  }
  function scores(host,c,field,ref,blocks,wet) {
    const {rows,stats}=c;
    const rain=field==='rain_in', pop=field==='pop';
    const reference=stats.find(s=>s.id===ref);
    const enough=rows.length>=168 && blocks>=12 && (!(rain||pop) || wet>=5);
    const overlap=stats.some(s=>['blend','local','adaptive'].includes(s.id));
    const rank=enough && !overlap && stats.length>1 && !pop;
    const ordered=rank?[...stats].sort(rain?verificationStats.compareRain:(a,b)=>a.score-b.score):stats;
    note(host,!enough?'Small sample. No ranking until 168 shared hours across 12 three-day blocks, plus five wet spells for precipitation.':
      rank?'Exploratory order by '+(rain?'CSI':'MAE')+'. A smaller miss alone does not establish skill.':
      overlap?'Source order only. Blended or local forecasts share inputs with other methods.':'Descriptive results only.');
    if (rain) {
      reportTable(host,'Rain detection',['Source','CSI','Hits','Misses','False alarms','Wet-hour avg. miss (in)'],
        ordered.map(s=>[labels[s.id],s.score==null?'No rain events':csiPercent(s.score),s.hits,s.misses,s.falseAlarms,fmt(s.wet,4)]));
      return;
    }
    if (pop) {
      reportTable(host,'Hourly event probability',['Source','Brier score','Wet hours','Total hours'],
        stats.map(s=>[labels[s.id],fmt(s.score,4),rows.filter(r=>r.actual).length,rows.length]));
      return;
    }
    reportTable(host,'Average forecast miss in '+fields[field][1],['Source','Average miss','Compared hours'],
      ordered.map(s=>[labels[s.id],fmt(s.mae),s.n]));
    const advanced=elt('details',null,'cl-notes');
    advanced.id='vf-advanced';
    advanced.open=advancedOpen;
    advanced.ontoggle=()=>{if (advanced.isConnected) advancedOpen=advanced.open;};
    advanced.append(elt('summary','Advanced statistics and uncertainty'));
    host.append(advanced);
    reportTable(advanced,'Error profile in '+fields[field][1],['Source','MAE','RMSE','Bias','Median |error|','P90','P95','Skill'],
      ordered.map(s=>[labels[s.id],...[s.mae,s.rmse,s.bias,s.median,s.p90,s.p95].map(x=>fmt(x)),
        s.id===ref?'Reference':pct(skill(s.mae,reference?.mae))]));
    const ranges=stats.flatMap(s=>s.coverage.map(x=>labels[s.id]+' · '+pct(x.level)+' interval covered '+pct(x.rate)+' of '+x.n+' readings.'));
    note(advanced,ranges.join(' ') || 'Prediction interval coverage unavailable. These forecasts supplied no usable bounds.');
    for (const s of stats) if (s.id!==ref && reference) {
      const ci=pairedInterval(rows,s.errors,reference.errors);
      if (ci) note(advanced,labels[s.id]+' minus '+labels[ref]+' · MAE difference '+fmt(s.mae-reference.mae)+' '+fields[field][1]+
        ' · 95% block interval '+fmt(ci[0])+' to '+fmt(ci[1])+'.');
    }
  }

  function diagnostics(host,c,field,ref) {
    const ids=c.stats.map(s=>s.id);
    if (!ids.includes(focusId)) {
      const next=ids.find(id=>id!==ref)||ids[0];
      if (focusId) announceChange('The inspection source is no longer selected. Showing '+labels[next]+'.');
      focusId=next;
    }
    const label=elt('label','Inspect one source');
    const select=elt('select');
    select.id='vf-focus';
    for (const id of ids) select.add(new Option(labels[id],id));
    select.value=focusId;
    const tools=elt('div',null,'tools'), body=elt('div');
    label.append(select);
    tools.append(label);
    host.append(tools,body);
    function draw() {
      focusId=select.value;
      body.replaceChildren();
      const grid=elt('div',null,'vf-grid');
      const dist=elt('div'), trend=elt('div');
      grid.append(dist,trend);
      body.append(grid);
      const unit=fields[field][1];
      const xs=c.stats.find(s=>s.id===focusId).errors;
      const step={temperature_f:2,dew_point_f:2,humidity_pct:5,wind_mph:2,wind_direction_deg:45,rain_in:.01,pop:.2}[field];
      const bins=Array(9).fill(0);
      for (const e of xs) bins[e===0?4:e<0?Math.max(0,4-Math.ceil(-e/step)):Math.min(8,4+Math.ceil(e/step))]++;
      title(dist,'Signed errors · '+(field==='pop'?'pp':unit));
      note(dist,field==='wind_direction_deg'?'Positive means clockwise.':'Negative means too low. Positive means too high.');
      const n=x=>String(+((field==='pop'?100:1)*x).toFixed(3));
      function bar(target,label,v,max,text) {
        const row=elt('div',null,'vf-bar'), fill=elt('i');
        fill.style.width=Math.abs(v)/max*100+'%';
        if (v<0) fill.className='negative';
        const track=elt('span');
        track.append(fill);
        row.append(elt('span',label),track,elt('span',text));
        target.append(row);
      }
      bins.forEach((count,i)=>{
        const k=i-4;
        const label=k===0?'Exact':k===-4?'< '+n(-3*step):k===4?'> '+n(3*step):
          k<0?'['+n(k*step)+', '+n((k+1)*step)+')':'('+n((k-1)*step)+', '+n(k*step)+']';
        bar(dist,label,count,Math.max(...bins),count);
      });
      const skillTrend=ref && ref!==focusId;
      title(trend,skillTrend?'Weekly skill':'Weekly '+(field==='rain_in'?'CSI':field==='pop'?'Brier score':'MAE'));
      note(trend,(skillTrend?'Against '+labels[ref]+'. ':'')+'Week of Monday · shared hours in parentheses. Partial weeks included.');
      const weeks=new Map();
      for (const r of c.rows) {
        const date=new Date(dayKey(r.at)+'T00:00:00Z');
        date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
        const monday=date.toISOString().slice(5,10);
        if (!weeks.has(monday)) weeks.set(monday,[]);
        weeks.get(monday).push(r);
      }
      const values=[...weeks].map(([week,rows])=>{
        const loss=profile(rows,focusId,field).score;
        return [week+' ('+rows.length+')',skillTrend?skill(loss,profile(rows,ref,field).score):loss];
      });
      const max=Math.max(.001,...values.map(x=>Math.abs(x[1])));
      for (const [week,v] of values) {
        const label=skillTrend?pct(v):field==='rain_in'?(v==null?'Dry':csiPercent(v)):fmt(v,3);
        bar(trend,week,v,max,label);
      }
      if (weeks.size===1) note(trend,'Only one week represented. No trend yet.');
      if (skillTrend) note(trend,'Green indicates a smaller miss than the reference. Rust indicates a larger miss.');
      const plotHost=elt('div');
      body.append(plotHost);
      redraw=()=>{plotHost.replaceChildren();replay(plotHost,c.rows,field,focusId);};
      redraw();
    }
    select.onchange=draw;
    draw();
  }
  function replay(host,rows,field,id) {
    const pop=field==='pop', rain=field==='rain_in', direction=field==='wind_direction_deg';
    const unit=pop?'%':field==='humidity_pct'?'%':fields[field][1];
    const scale=pop?100:1;
    const times=[],lookup=new Map(rows.map(r=>[r.at,r]));
    for (let t=rows[0].at;t<=rows.at(-1).at;t+=3600) times.push(t);
    const lines=[{name:'Ecowitt',color:'#176254'},{name:labels[id],color:'#ab4922',dash:'6 3'}];
    for (const [i,s] of lines.entries()) s.values=times.map(t=>{
      const r=lookup.get(t);
      return r?{v:scale*(i?r.pairs[id][1]:r.actual)}:null;
    });
    const legend=elt('div',null,'cl-legend');
    legend.append(...lines.map(legendItem));
    host.append(legend);
    const plot=graph(host,'Event replay · '+(pop?'event 0 or 100 vs probability %':unit),lines,times,false,
      {positive:rain||pop||direction,pointsOnly:direction||pop});
    if (!plot) return;
    const slider=elt('input',null,'time-picker'), readout=elt('div',null,'inspection');
    slider.type='range';
    slider.id='vf-inspection';
    slider.min=0;
    slider.max=rows.length-1;
    slider.setAttribute('aria-label','Replay shared forecast hours');
    const stamp=t=>new Date(t*1000).toLocaleString('en-US',{timeZone:'America/Denver',month:'short',day:'numeric',
      hour:'numeric',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
    function inspect(i) {
      const r=rows[i], [issue,v,input]=r.pairs[id];
      if (replayTime===r.at && readout.childElementCount) return;
      replayTime=r.at;
      plot.show((r.at-times[0])/3600);
      slider.value=i;
      const number=n=>fmt(n*scale,rain?3:1)+' '+unit;
      const obs=pop?(r.actual?'Wet':'Dry'):number(r.actual);
      const provenance=id==='normal'?'1991–2020 hourly reference':id==='last'?'Reading '+stamp(input)+' · available '+stamp(issue):
        'Saved '+stamp(issue)+' · '+fmt((r.at-issue)/3600,2)+' h ahead';
      readout.replaceChildren(elt('b',(rain||pop?'Hour starting ':'Target ')+stamp(r.at)),
        elt('span',labels[id]+' '+number(v)),elt('span',provenance),
        elt('span','Ecowitt '+obs+' · '+['measured','recovered','hour ending'][r.q]+' '+stamp(r.sensor)));
      slider.setAttribute('aria-valuetext',readout.innerText.replaceAll('\n',' '));
    }
    plot.plot.onpointerdown=plot.plot.onpointermove=e=>{
      const t=times[0]+plot.index(e)*3600;
      inspect(rows.reduce((best,r,i)=>Math.abs(r.at-t)<Math.abs(rows[best].at-t)?i:best,0));
    };
    slider.oninput=()=>inspect(+slider.value);
    host.append(slider,readout);
    const index=rows.findIndex(r=>r.at===replayTime);
    if (index<0 && replayTime!=null) announceChange('The inspected hour is unavailable. Showing the latest shared hour.');
    inspect(index<0?rows.length-1:index);
  }
  function render() {
    const field=get('field'),ref=get('ref'),host=el('results');
    redraw=null;
    if (el('advanced')) advancedOpen=el('advanced').open;
    host.replaceChildren();
    const records=subset(archive.fields[field]||[]);
    if (!records) return note(host,'Check the date or temperature limits. Minimum must be at or below maximum.');
    const ids=[];
    for (const input of el('sources').querySelectorAll('input')) {
      if (input.disabled && input.value!==ref) input.checked=input.dataset.chosen==='true';
      if (!input.disabled && input.value===ref) input.dataset.chosen=String(input.checked);
      input.disabled=input.value===ref;
      if (input.disabled) input.checked=true;
      if (input.checked) ids.push(input.value);
    }
    if (!leads.length) return note(host,'No compatible saved forecasts and station readings yet for this measurement. No score is available.');
    if (!ids.length || ids.every(id=>['normal','last'].includes(id))) return note(host,'Choose at least one saved forecast source.');
    if (!records.length) return note(host,'No eligible observations for these filters. Try a wider range.');
    const columns=leads.map(i=>{
      const c=cohort(records,i,ids);
      return {...c,i,stats:ids.map(id=>profile(c.rows,id,field))};
    });
    const c=columns.find(x=>x.i===+get('lead'));
    heatmap(host,field,columns,ids);
    const {rows,counts}=c;
    const blocks=new Set(rows.map(r=>Math.floor(r.at/259200))).size;
    const spells=new Set(rows.map(r=>events.get(r.at)).filter(Boolean)).size;
    const wetHours=rows.filter(r=>r.rain>=.01).length;
    const covered=rows.filter(r=>r.rain!=null).length;
    title(host,leadName(c.i)+' ahead · '+rows.length+' shared hours');
    const range=rows.length?dayKey(rows[0].at)+' to '+dayKey(rows.at(-1).at)+' · ':'';
    const info=elt('p',range+pct(rows.length/records.length)+' of '+records.length+' eligible observations · '+blocks+
      ' three-day blocks · '+(covered?spells+' wet spells ('+wetHours+' wet of '+covered+' screened hours)':'Wet spells unknown')+
      '. Independent storm count unknown.','guide');
    info.setAttribute('role','status');
    host.append(info);
    note(host,'Available before pairing · '+ids.map(id=>labels[id]+' '+counts[id]).join(' · '));
    if (!rows.length) return note(host,'No hours in common. Remove a source, change the reference or try a different lead.');
    scores(host,c,field,ref,blocks,spells);
    diagnostics(host,c,field,ref);
  }
  let requested;
  function inspect(lead,from,to) {
    requested={lead,from,to};
    if (!archive) return;
    requested=null;
    set('field','temperature_f');
    for (const id of ['season','hour','regime','min','max','wind','quality']) set(id,'');
    focusId=replayTime=null;
    preferences={lead,ref:'nws',ids:['adaptive','nws','last'],customEnd:true};
    selectField(true);
    set('from',from);
    set('to',to);
    render();
  }
  async function load(timestamp,force=false) {
    if (timestamp===key && !force) {
      if (archive && el('retry').hidden && nowSeconds()-archive.asOf>3600 && !el('message').textContent.includes('Stale'))
        el('message').textContent+=' · Stale archive';
      return;
    }
    key=timestamp;
    const request=++seq;
    if (!archive) el('message').textContent='Loading saved forecasts…';
    el('retry').hidden=true;
    try {
      const data=await json('./data/verification.json');
      if (request!==seq) return;
      if (olderSnapshot(data.asOf,archive?.asOf)) throw Error('Older archive');
      if (!data.fields || !Array.isArray(data.edges) || !Number.isFinite(data.asOf)) throw Error();
      keepView(()=>{
        const previous=get('field');
        const followLatest=archive && get('to')===dayKey(archive.asOf) && !preferences.customEnd;
        archive=data;
        if (followLatest) set('to',dayKey(data.asOf));
        el('field').replaceChildren(...Object.entries(fields).map(([id,[label]])=>new Option(label,id)));
        if (previous) set('field',previous);
        el('controls').onchange=e=>{
          if (e.target===el('field')) selectField(true);
          else if (e.target===el('lead')) preferences.lead=+get('lead');
          else if (e.target===el('ref')) preferences.ref=get('ref');
          else if (e.target===el('to')) preferences.customEnd=true;
          else if (el('sources').contains(e.target)) rememberSources();
          keepView(render);
        };
        el('reset').onclick=reset;
        el('ready').hidden=false;
        el('message').textContent='Firestone town forecasts · archive through '+when(data.asOf)+' MT'+
          (nowSeconds()-data.asOf>3600?' · Stale archive':'');
        if (requested) inspect(requested.lead,requested.from,requested.to);
        else if (previous) {selectField(true);render();} else reset();
      });
    } catch {
      if (request!==seq) return;
      key=undefined;
      el('ready').hidden=!archive;
      el('message').textContent=archive?'Update failed. Showing saved verification through '+when(archive.asOf)+' MT.':
        'Verification archive unavailable. Other Lab reports are separate.';
      el('retry').hidden=false;
      el('retry').onclick=()=>load(timestamp,true);
    }
  }
  return {load,inspect,resize:()=>redraw?.()};
})();
