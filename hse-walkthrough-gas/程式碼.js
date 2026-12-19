/**
 * NMDC ENERGY — HSE INSPECTION walkthrough (MFY)
 * HSE 現場巡查紀錄系統 — Google Apps Script 後端
 *
 * 輸出格式對齊範本：HSE Walkthrough Inspection_中英.docx
 *   A4 橫式、7 欄主表（S/N｜OBSERVATIONS｜RECOMMENDATIONS｜ACTION BY｜STATUS｜TARGET DATE｜CLOSE-OUT DATE）
 *   表頭含 NMDC 標誌、Team Members（固定班底）／Project and Location／Date
 *   每筆下方加一列照片列，左右對半切成「改善前 BEFORE｜改善後 AFTER」兩格
 *   文末 Distribution 分發對象表
 *
 * 注意：本檔只處理自己的試算表與 Drive 資料夾，與既有的環安衛管理系統完全獨立。
 */

var ACCESS_KEY = 'nmdc-hse-2026-key';
var TZ = 'Asia/Taipei';

var PK = {
  ssId: 'HSE_WT_SS_ID',
  rootId: 'HSE_WT_ROOT_ID',
  photoId: 'HSE_WT_PHOTO_ID',
  reportId: 'HSE_WT_REPORT_ID'
};

var SH = { rec: 'Records', pho: 'Photos', cfg: 'Settings', rep: 'Reports' };
var SCHEMA = 'v6';   // v3：取消 Pending 待複查；v4：加入危害種類 hazard；v5：來源 source（contractor＝承包商填報頁）；v6：Smartsheet 上傳欄位

// 欄位順序＝試算表欄位順序，只能往後加，中間插欄會把既有資料整排錯開。
var REC_COLS = ['id', 'date', 'time', 'reporter', 'members', 'project', 'contractor',
  'obsZh', 'obsEn', 'recZh', 'recEn', 'actionBy', 'risk', 'targetDate',
  'status', 'closeOutDate', 'createdAt', 'updatedAt', 'deleted', 'hazard', 'source',
  'obsType', 'operation', 'smRowId', 'smAt'];
var PHO_COLS = ['id', 'recordId', 'kind', 'fileId', 'name', 'createdAt', 'deleted'];
var REP_COLS = ['date', 'docId', 'pdfId', 'docxId', 'generatedAt', 'scope'];   // scope 空白＝全部，數字＝勾選版的筆數

var DEFAULTS = {
  members: ['Jin', 'Ben', 'Elson', 'Raymond'],   // 固定班底，報告抬頭照這個順序印
  actionBy: ['Construction 施工', 'Piping 配管', 'Structure 結構', 'Painting 塗裝',
    'E&I 電儀', 'Scaffolding 鷹架', 'Lifting 吊掛', 'Logistics 物流',
    'Subcontractor 協力廠商', 'HSE 環安衛'],
  contractors: ['Hi-E', 'MGT', 'HH', 'BY'],
  // 「中文 English」一串，印報告時用第一個英文字母切開（splitBi_）
  hazards: ['墜落防護 Fall protection', '跌倒滑倒 Slip and trips', '衝撞／碰撞 Collision',
    '照明不足 Insufficient lighting', '捲夾危害 Nip/pinch', '穿刺危害 Puncture hazard',
    '整理整頓 Housekeeping', '吊掛作業 Lifting operation', '高壓氣體設備 High-pressure gas equipment',
    '動火作業 Hot Work', '切、割傷 Cuts and lacerations', '個人防護具 PPE',
    '感電危害 Electrical hazard', '局限空間 Confined space', '物料儲存 Material storage',
    '營建機械設備 Construction equipment/machinery', '安全通道 Pedestrian', '施工架 Scaffolding',
    '環境危害 Environmental hazard', '工作許可 Permit to work', '門禁管制 Access control',
    '防火防護措施 Fire Prevention Measure', '熱危害防制措施 Heat Hazard Prevention Measure',
    '防護措施 Protective Measure', '警示／標示 Warning / Signage / Labeling',
    '自動檢查 Self-inspection', '倒塌／崩塌 Collapse / Cave-in', '物體飛落 Falling objects',
    '人員權責 Roles and Responsibilities', '火災／爆炸 Fire / Explosion',
    '優點 Good practice', '其他 Other'],
  // 這兩份清單照 SOC sheet 的下拉選項，上傳時要完全一致
  obsTypes: ['優點 Good practice', '不安全行為 Unsafe action', '不安全條件 Unsafe condition'],
  operations: ['潛盾作業 HDD', '潛水作業 Diving', '海管鋪設 Subsea pipeline laying', '海底疏浚 Subsea dreging',
    '陸上開挖回填 Onshore excavation/backfill', '假設工程 Temporary facility', '物流運輸 Logistic & transportation',
    '地質調查 Geological survey', '破堤作業 Seawall Breaking', '清障作業 Obstacle removal', '其他作業 Other'],
  project: 'MFY',
  riskDays: { P1: 3, P2: 7, P3: 14 },
  hseRep: '',
  sectionRep: '',
  contractorDays: 3,        // 承包商填報頁的預設改善期限（巡查日＋N 天）
  overdueMail: false,       // 逾期是否每天寄信給承包商負責人
  contractorEmails: {},     // 承包商名稱 → 負責人信箱（多個用逗號分隔）
  overdueCc: '',            // 逾期通知的副本收件人
  // 通知信收件人（新增巡查、承包商回報、承包商補件結案；由承包商回報頁代寄），逗號分隔
  notifyTo: 'jin.wang@nmdc-group.com, raymond.huang@nmdc-group.com, ben.cheng@nmdc-group.com, elson.liu@nmdc-group.com, paul.tong@nmdc-group.com'
};

/* ============================ 入口 ============================ */

function doGet(e) {
  var k = (e && e.parameter && e.parameter.k) || '';
  if (k !== ACCESS_KEY) {
    return HtmlService.createHtmlOutput(
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<div style="font-family:system-ui;padding:40px;text-align:center;color:#46566a">' +
      '<h2 style="color:#16324f">NMDC ENERGY</h2>' +
      '<p>HSE Walkthrough Inspection</p>' +
      '<p style="color:#c62828">網址不正確或缺少存取金鑰。<br>Invalid link or missing access key.</p></div>'
    ).setTitle('HSE Walkthrough Inspection');
  }
  // 診斷用（唯讀／可重跑）：?act=boot 看資料、?act=report&date=YYYY-MM-DD 看匯出結果與錯誤訊息
  var act = (e && e.parameter && e.parameter.act) || '';
  if (act) {
    var out;
    try {
      if (act === 'boot') out = hseBoot(ACCESS_KEY, e.parameter.date || '');
      else if (act === 'report') out = hseBuildReport(ACCESS_KEY, e.parameter.date || '');
      else if (act === 'stats') out = hseStats(ACCESS_KEY, e.parameter.from || '', e.parameter.to || '');
      else if (act === 'list') out = hseList(ACCESS_KEY, e.parameter.f || '');
      // 承包商填報頁（另一支 GAS）要直接寫進同一份試算表與照片資料夾，用這個查 ID
      else if (act === 'ids') { var ir = ensure_(); out = { ok: true, ssId: ir.ssId, photoId: ir.photoId }; }
      else out = { ok: false, error: 'unknown act' };
    } catch (err) {
      out = { ok: false, error: String(err && err.message || err), stack: String(err && err.stack || '') };
    }
    return ContentService.createTextOutput(JSON.stringify(out, null, 1))
      .setMimeType(ContentService.MimeType.JSON);
  }

  var t = HtmlService.createTemplateFromFile('頁面');
  t.KEY = ACCESS_KEY;
  t.LOGO = LOGO_B64;   // 與報告共用同一張範本標誌，不另外畫
  // 通知信的連結會帶 &d=YYYY-MM-DD，打開直接跳到那一天
  var d0 = String((e && e.parameter && e.parameter.d) || '');
  t.DATE = /^\d{4}-\d{2}-\d{2}$/.test(d0) ? d0 : '';
  // &e=<紀錄 id>：通知信的「編輯這一筆」，打開後直接進那筆的編輯表單
  var e0 = String((e && e.parameter && e.parameter.e) || '');
  t.EID = /^R[a-z0-9]+$/.test(e0) ? e0 : '';
  return t.evaluate()
    .setTitle(SITE + ' HSE 現場巡查紀錄')
    .addMetaTag('viewport', 'width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function auth_(key) {
  if (key !== ACCESS_KEY) throw new Error('未授權 Unauthorized');
}

/* ============================ 初始化 ============================ */

function setup() {
  var r = ensure_();
  var out = 'Spreadsheet: ' + SpreadsheetApp.openById(r.ssId).getUrl() +
    '\nDrive 資料夾: ' + DriveApp.getFolderById(r.rootId).getUrl();
  Logger.log(out);
  return out;
}

function ensure_() {
  var p = PropertiesService.getScriptProperties();
  var ssId = p.getProperty(PK.ssId);
  var ss;
  if (ssId) {
    try { ss = SpreadsheetApp.openById(ssId); } catch (err) { ssId = null; }
  }
  var rootId = p.getProperty(PK.rootId);
  var root;
  if (rootId) {
    try { root = DriveApp.getFolderById(rootId); } catch (err) { rootId = null; }
  }
  if (!root) {
    root = DriveApp.createFolder('NMDC HSE Walkthrough 現場巡查紀錄');
    rootId = root.getId();
    p.setProperty(PK.rootId, rootId);
    p.deleteProperty(PK.photoId);
    p.deleteProperty(PK.reportId);
  }
  var photoId = subFolder_(p, root, PK.photoId, '照片 Photos');
  var reportId = subFolder_(p, root, PK.reportId, '報告 Reports');

  if (!ss) {
    ss = SpreadsheetApp.create('HSE Walkthrough 巡查資料');
    ssId = ss.getId();
    p.setProperty(PK.ssId, ssId);
    try { DriveApp.getFileById(ssId).moveTo(root); } catch (err) { }
    var first = ss.getSheets()[0];
    first.setName(SH.rec);
    p.deleteProperty('HSE_WT_SCHEMA');
  }
  // 每次呼叫都重建表頭很浪費時間；結構確認過一次就記下來。
  if (p.getProperty('HSE_WT_SCHEMA') !== SCHEMA + '|' + ssId) {
    headers_(ss, SH.rec, REC_COLS);
    headers_(ss, SH.pho, PHO_COLS);
    headers_(ss, SH.rep, REP_COLS);
    headers_(ss, SH.cfg, ['key', 'value']);
    seedConfig_(ss);
    migratePending_(ss);
    p.setProperty('HSE_WT_SCHEMA', SCHEMA + '|' + ssId);
  }
  return { ssId: ssId, rootId: rootId, photoId: photoId, reportId: reportId, ss: ss };
}

function subFolder_(p, root, propKey, name) {
  var id = p.getProperty(propKey);
  if (id) {
    try { DriveApp.getFolderById(id); return id; } catch (err) { }
  }
  var it = root.getFoldersByName(name);
  var f = it.hasNext() ? it.next() : root.createFolder(name);
  p.setProperty(propKey, f.getId());
  return f.getId();
}

function headers_(ss, name, cols) {
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  var cur = sh.getLastColumn() ? sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0] : [];
  if (cur.join('|') !== cols.join('|')) {
    sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, 1, cols.length).setFontWeight('bold').setBackground('#eef1f6');
  }
  return sh;
}

function seedConfig_(ss) {
  var sh = ss.getSheetByName(SH.cfg);
  var have = {};
  var n = sh.getLastRow();
  if (n > 1) {
    sh.getRange(2, 1, n - 1, 2).getValues().forEach(function (r) { if (r[0]) have[r[0]] = 1; });
  }
  var add = [];
  Object.keys(DEFAULTS).forEach(function (k) {
    if (!have[k]) add.push([k, JSON.stringify(DEFAULTS[k])]);
  });
  if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, 2).setValues(add);

  // 清掉已淘汰的設定鍵（例如 v1 的 areas 區域清單）
  var n2 = sh.getLastRow();
  if (n2 > 1) {
    var vals = sh.getRange(2, 1, n2 - 1, 2).getValues()
      .filter(function (r) { return r[0] && DEFAULTS.hasOwnProperty(r[0]); });
    sh.getRange(2, 1, n2 - 1, 2).clearContent();
    if (vals.length) sh.getRange(2, 1, vals.length, 2).setValues(vals);
  }
}

/**
 * 舊的 Pending 待複查已經取消：貼了改善後照片就直接結案。
 * 既有的 Pending 紀錄一律轉成 Closed，沒有結案日期的就補上最後更新那天。
 */
function migratePending_(ss) {
  var sh = ss.getSheetByName(SH.rec);
  var n = sh.getLastRow();
  if (n < 2) return;
  var si = REC_COLS.indexOf('status') + 1;
  var ci = REC_COLS.indexOf('closeOutDate') + 1;
  var ui = REC_COLS.indexOf('updatedAt') + 1;
  var st = sh.getRange(2, si, n - 1, 1).getValues();
  var cd = sh.getRange(2, ci, n - 1, 1).getValues();
  var ud = sh.getRange(2, ui, n - 1, 1).getValues();
  var hit = false;
  for (var i = 0; i < st.length; i++) {
    if (String(st[i][0]) !== 'Pending') continue;
    st[i][0] = 'Closed';
    if (!ymd_(cd[i][0])) cd[i][0] = ymd_(String(ud[i][0]).slice(0, 10)) || today_();
    hit = true;
  }
  if (!hit) return;
  sh.getRange(2, si, n - 1, 1).setValues(st);
  sh.getRange(2, ci, n - 1, 1).setValues(cd);
}

function cfg_(ss) {
  var sh = ss.getSheetByName(SH.cfg);
  var out = JSON.parse(JSON.stringify(DEFAULTS));
  var n = sh.getLastRow();
  if (n > 1) {
    sh.getRange(2, 1, n - 1, 2).getValues().forEach(function (r) {
      if (!r[0]) return;
      try { out[r[0]] = JSON.parse(r[1]); } catch (err) { out[r[0]] = r[1]; }
    });
  }
  return out;
}

/* ============================ 資料存取 ============================ */

function rows_(sh, cols) {
  var n = sh.getLastRow();
  if (n < 2) return [];
  var vals = sh.getRange(2, 1, n - 1, cols.length).getValues();
  var out = [];
  for (var i = 0; i < vals.length; i++) {
    var o = { _row: i + 2 };
    for (var j = 0; j < cols.length; j++) o[cols[j]] = vals[i][j];
    if (!o.id) continue;
    if (String(o.deleted) === '1' || o.deleted === true) continue;
    out.push(o);
  }
  return out;
}

function ymd_(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  }
  return String(v).trim();
}

function hm_(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, TZ, 'HH:mm');
  }
  return String(v).trim();
}

function today_() {
  return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
}

function newId_(p) {
  return p + Date.now().toString(36) + Math.random().toString(36).substring(2, 7);
}

/** 試算表可能把時間字串轉成 Date，比較前先統一成字串 */
function stampS_(v) {
  return v instanceof Date ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss') : String(v || '');
}

function photoUrl_(fileId) {
  return 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w800';
}

function packRec_(r, photos) {
  return {
    id: r.id,
    date: ymd_(r.date),
    time: hm_(r.time),
    reporter: r.reporter || '',
    members: r.members ? String(r.members).split(',').map(function (s) { return s.trim(); }).filter(String) : [],
    project: r.project || '',
    contractor: r.contractor || '',
    hazard: r.hazard || '',
    obsZh: r.obsZh || '', obsEn: r.obsEn || '',
    recZh: r.recZh || '', recEn: r.recEn || '',
    actionBy: r.actionBy || '',
    risk: r.risk || '',
    targetDate: ymd_(r.targetDate),
    status: status_(r.status),
    closeOutDate: ymd_(r.closeOutDate),
    source: r.source || '',
    obsType: r.obsType || '',
    operation: r.operation || '',
    updatedAt: stampS_(r.updatedAt),
    smAt: stampS_(r.smAt),
    photos: photos || []
  };
}

function photosByRecord_(ss) {
  var list = rows_(ss.getSheetByName(SH.pho), PHO_COLS);
  var map = {};
  list.forEach(function (p) {
    (map[p.recordId] = map[p.recordId] || []).push({
      id: p.id, kind: p.kind, fileId: p.fileId,
      url: photoUrl_(p.fileId),
      open: 'https://drive.google.com/file/d/' + p.fileId + '/view'
    });
  });
  return map;
}

/* ============================ API ============================ */

/**
 * 把「墜落防護 Fall protection」這種中英合寫的項目切成兩半。
 * 規則很土但夠用：第一個 A–Z／a–z 出現的地方就是英文的開頭。
 * 只打中文的話 en 會是空字串，報告的英文行就不加標籤。
 */
function splitBi_(s) {
  var t = String(s || '').trim();
  if (!t) return { zh: '', en: '' };
  var i = t.search(/[A-Za-z]/);
  if (i <= 0) return { zh: t, en: '' };
  return { zh: t.slice(0, i).trim(), en: t.slice(i).trim() };
}

/** 只有 Open／Closed 兩種狀態；舊資料的 Pending 一律當作已結案。 */
function status_(v) {
  var s = String(v || 'Open');
  return (s === 'Closed' || s === 'Pending') ? 'Closed' : 'Open';
}

function hseBoot(key, date) {
  auth_(key);
  var r = ensure_();
  var ss = r.ss;
  // 距上次同步超過一小時就先跟 Smartsheet 對一次清單；失敗不影響開啟
  try { smSyncLists_(ss, false); } catch (e) { console.warn('Smartsheet 清單同步：' + (e.message || e)); }
  var cfg = cfg_(ss);
  var recs = rows_(ss.getSheetByName(SH.rec), REC_COLS);
  var pmap = photosByRecord_(ss);
  var td = today_();

  var counts = { total: 0, open: 0, closed: 0, overdue: 0, nosm: 0 };   // nosm＝還沒上傳過 Smartsheet（SOC）
  var dates = {};
  var cal = {};   // 日曆用：日期 → [總數, 未結案, 承包商填報, 已上傳 Smartsheet]
  recs.forEach(function (x) {
    counts.total++;
    var st = status_(x.status);
    x.status = st;
    if (st === 'Closed') counts.closed++;
    else counts.open++;
    if (st !== 'Closed' && ymd_(x.targetDate) && ymd_(x.targetDate) < td) counts.overdue++;
    if (!String(x.smAt || '').trim()) counts.nosm++;
    var d = ymd_(x.date);
    if (d) {
      dates[d] = (dates[d] || 0) + 1;
      var c = cal[d] || (cal[d] = [0, 0, 0, 0]);
      c[0]++;
      if (st !== 'Closed') c[1]++;
      if (x.source === 'contractor') c[2]++;
      if (x.smRowId) c[3]++;
    }
  });

  var want = date || td;
  var day = recs.filter(function (x) { return ymd_(x.date) === want; });
  day.sort(function (a, b) {
    var t = hm_(a.time).localeCompare(hm_(b.time));
    return t !== 0 ? t : String(a.createdAt).localeCompare(String(b.createdAt));
  });

  return {
    ok: true,
    today: td,
    date: want,
    config: cfg,
    smReady: !!PropertiesService.getScriptProperties().getProperty(SM_TOKEN_KEY),
    smListsAt: PropertiesService.getScriptProperties().getProperty(SM_LISTS_OK) || '',
    counts: counts,
    cal: cal,
    dates: Object.keys(dates).sort().reverse().slice(0, 120).map(function (d) {
      return { date: d, n: dates[d] };
    }),
    records: day.map(function (x, i) {
      var o = packRec_(x, pmap[x.id] || []);
      o.sn = i + 1;
      return o;
    })
  };
}

/**
 * 危害種類統計：日期區間內每個危害種類各幾筆，附帶開放中／已結案。
 * from／to 留空就是不設下限／上限，兩個都留空＝全部。
 */
function hseStats(key, from, to) {
  auth_(key);
  var r = ensure_();
  var recs = rows_(r.ss.getSheetByName(SH.rec), REC_COLS);
  var f = ymd_(from), t = ymd_(to);
  var tot = { total: 0, open: 0, closed: 0 };
  var map = {};
  var first = '', last = '';

  recs.forEach(function (x) {
    var d = ymd_(x.date);
    if (!d) return;
    if (f && d < f) return;
    if (t && d > t) return;
    if (!first || d < first) first = d;
    if (!last || d > last) last = d;

    var closed = status_(x.status) === 'Closed';
    tot.total++;
    if (closed) tot.closed++; else tot.open++;

    var h = String(x.hazard || '').trim() || '__none__';
    if (!map[h]) map[h] = { hazard: h, total: 0, open: 0, closed: 0 };
    map[h].total++;
    if (closed) map[h].closed++; else map[h].open++;
  });

  var rowsOut = Object.keys(map).map(function (k) { return map[k]; });
  // 筆數多的排前面，一樣多就照名稱，未分類的一律墊底
  rowsOut.sort(function (a, b) {
    if (a.hazard === '__none__') return 1;
    if (b.hazard === '__none__') return -1;
    return b.total - a.total || a.hazard.localeCompare(b.hazard);
  });

  return { ok: true, from: f, to: t, first: first, last: last, totals: tot, rows: rowsOut };
}

/**
 * 跨日期清單：主畫面上方五顆按鈕用。f＝''（全部）／Open／Closed／overdue／nosm（未上傳 SOC）。
 * sn 跟按日期看時一樣，是當天依時間排序的項次。
 */
function hseList(key, f) {
  auth_(key);
  var r = ensure_();
  var recs = rows_(r.ss.getSheetByName(SH.rec), REC_COLS);
  var pmap = photosByRecord_(r.ss);
  var td = today_();
  var byDay = {};
  recs.forEach(function (x) { var d = ymd_(x.date); (byDay[d] = byDay[d] || []).push(x); });
  Object.keys(byDay).forEach(function (d) {
    byDay[d].sort(function (a, b) {
      var t = hm_(a.time).localeCompare(hm_(b.time));
      return t !== 0 ? t : String(a.createdAt).localeCompare(String(b.createdAt));
    });
    byDay[d].forEach(function (x, i) { x._sn = i + 1; });
  });
  var out = recs.filter(function (x) {
    var st = status_(x.status);
    if (f === 'Open' || f === 'Closed') return st === f;
    if (f === 'overdue') return st !== 'Closed' && ymd_(x.targetDate) && ymd_(x.targetDate) < td;
    if (f === 'nosm') return !String(x.smAt || '').trim();
    return true;
  });
  return {
    ok: true, today: td, filter: f,
    records: out.map(function (x) { var o = packRec_(x, pmap[x.id] || []); o.sn = x._sn; return o; })
  };
}

function hseSearch(key, q, status) {
  auth_(key);
  var r = ensure_();
  var recs = rows_(r.ss.getSheetByName(SH.rec), REC_COLS);
  var pmap = photosByRecord_(r.ss);
  var s = String(q || '').toLowerCase();
  var out = recs.filter(function (x) {
    if (status && status_(x.status) !== status_(status)) return false;
    if (!s) return true;
    return [x.obsZh, x.obsEn, x.recZh, x.recEn, x.actionBy, x.contractor, x.reporter]
      .join(' ').toLowerCase().indexOf(s) >= 0;
  });
  out.sort(function (a, b) { return ymd_(b.date).localeCompare(ymd_(a.date)); });
  return {
    ok: true,
    records: out.slice(0, 200).map(function (x) { return packRec_(x, pmap[x.id] || []); })
  };
}

function hseTranslate(key, text, from, to) {
  auth_(key);
  try {
    var s = String(text || '').trim();
    if (!s) return { ok: true, text: '' };
    return { ok: true, text: LanguageApp.translate(s, from || 'zh-TW', to || 'en') };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/**
 * 新增（不是編輯）成功後寄通知信，鎖放掉才寄，不卡住別人存檔。
 * 新增時就附改善後照片而結案的，只寄一封結案信（改善前＋改善後照片）；編輯時貼了改善後照片而結案也寄結案信。
 */
function hseSave(key, payload) {
  auth_(key);
  var res = saveRec_(payload);
  if (res.ok && (res.isNew || res.closed)) res.mailed = notifyNew_(res.id, res.closed);
  delete res.isNew;
  return res;
}

/**
 * 通知信請承包商回報頁代寄（同一套版面、同一份 NOTIFY 名單、CC 承包商信箱），
 * 跟逾期通知一樣，主系統不用多要寄信權限。寄失敗不影響存檔。
 */
function notifyNew_(id, close) {
  try {
    var res = UrlFetchApp.fetch(CONTRACTOR_URL + '?act=wtnotify&key=' + OVERDUE_KEY + '&id=' + encodeURIComponent(id) + (close ? '&close=1' : ''), { muteHttpExceptions: true });
    var out = JSON.parse(res.getContentText());
    if (!out.ok) console.error('notify failed: ' + out.error);
    return !!out.ok;
  } catch (e) {
    console.error('notify failed: ' + (e && e.message || e));
    return false;
  }
}

function saveRec_(payload) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    var ss = r.ss;
    var sh = ss.getSheetByName(SH.rec);
    var now = new Date();
    var nowS = Utilities.formatDate(now, TZ, 'yyyy-MM-dd HH:mm:ss');

    var obsZh = String(payload.obsZh || '').trim();
    var recZh = String(payload.recZh || '').trim();
    if (!payload.date) throw new Error('請選擇巡查日期');
    if (!payload.reporter) throw new Error('請填寫填報人');
    if (!obsZh) throw new Error('請填寫巡查發現');
    if (!recZh) throw new Error('請填寫改善建議');

    var rec = {
      id: payload.id || newId_('R'),
      date: ymd_(payload.date),
      time: hm_(payload.time) || Utilities.formatDate(now, TZ, 'HH:mm'),
      reporter: String(payload.reporter || '').trim(),
      members: (payload.members || []).join(', '),
      project: String(payload.project || DEFAULTS.project).trim(),
      contractor: String(payload.contractor || '').trim(),
      hazard: String(payload.hazard || '').trim(),
      obsZh: obsZh,
      obsEn: String(payload.obsEn || '').trim(),
      recZh: recZh,
      recEn: String(payload.recEn || '').trim(),
      actionBy: String(payload.actionBy || '').trim(),
      risk: String(payload.risk || '').trim(),
      targetDate: ymd_(payload.targetDate),
      status: status_(payload.status),
      closeOutDate: ymd_(payload.closeOutDate),
      createdAt: nowS,
      updatedAt: nowS,
      deleted: '',
      source: '',
      obsType: String(payload.obsType || '').trim(),
      operation: String(payload.operation || '').trim(),
      smRowId: '',
      smAt: ''
    };

    var existing = null;
    if (payload.id) {
      var all = rows_(sh, REC_COLS);
      for (var i = 0; i < all.length; i++) if (all[i].id === payload.id) { existing = all[i]; break; }
    }
    if (existing) {
      rec.createdAt = existing.createdAt;
      rec.source = existing.source || '';
      rec.obsType = rec.obsType || existing.obsType || '';
      rec.operation = rec.operation || existing.operation || '';
      rec.smRowId = existing.smRowId || '';
      rec.smAt = existing.smAt || '';
      sh.getRange(existing._row, 1, 1, REC_COLS.length)
        .setValues([REC_COLS.map(function (c) { return rec[c]; })]);
    } else {
      sh.appendRow(REC_COLS.map(function (c) { return rec[c]; }));
    }

    var n = addPhotos_(ss, r.photoId, rec, payload.photos || [], 'before');
    // 填報時就附改善後照片（當場改善）→ 直接結案，結案日給今天
    var na = addPhotos_(ss, r.photoId, rec, payload.afterPhotos || [], 'after');
    var closed = false;
    if (na > 0 && rec.status === 'Open') {
      var row = existing ? existing._row : sh.getLastRow();
      setCell_(sh, row, 'status', 'Closed');
      if (!rec.closeOutDate) setCell_(sh, row, 'closeOutDate', today_());
      closed = true;
    }
    return { ok: true, id: rec.id, photoCount: n, afterCount: na, closed: closed, isNew: !existing };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function addPhotos_(ss, photoFolderId, rec, photos, kind) {
  if (!photos || !photos.length) return 0;
  var folder = DriveApp.getFolderById(photoFolderId);
  var sh = ss.getSheetByName(SH.pho);
  var nowS = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss');
  var out = [];
  for (var i = 0; i < photos.length; i++) {
    var d = photos[i] && photos[i].data;
    if (!d) continue;
    try {
      var bytes = Utilities.base64Decode(d);
      var name = rec.date + '_' + rec.id + '_' + kind + '_' + (i + 1) + '.jpg';
      var blob = Utilities.newBlob(bytes, 'image/jpeg', name);
      var f = folder.createFile(blob);
      try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
      out.push([newId_('P'), rec.id, kind, f.getId(), name, nowS, '']);
    } catch (e) { }
  }
  if (out.length) sh.getRange(sh.getLastRow() + 1, 1, out.length, PHO_COLS.length).setValues(out);
  return out.length;
}

/** 貼了改善後照片而結案時，寄結案通知信（改善前＋改善後照片）；鎖放掉才寄 */
function hseAddPhotos(key, id, photos, kind) {
  auth_(key);
  var res = addPhotosRec_(id, photos, kind);
  if (res.ok && res.closed) res.mailed = notifyNew_(id, true);
  return res;
}

function addPhotosRec_(id, photos, kind) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    var ss = r.ss;
    var sh = ss.getSheetByName(SH.rec);
    var all = rows_(sh, REC_COLS);
    var rec = null;
    for (var i = 0; i < all.length; i++) if (all[i].id === id) { rec = all[i]; break; }
    if (!rec) throw new Error('找不到這筆紀錄');
    rec.date = ymd_(rec.date);
    var k = kind === 'before' ? 'before' : 'after';
    var n = addPhotos_(ss, r.photoId, rec, photos || [], k);
    // 貼了改善後照片就直接結案，日期先給今天，使用者可以在卡片上改
    var closed = false;
    if (k === 'after' && n > 0 && status_(rec.status) === 'Open') {
      setCell_(sh, rec._row, 'status', 'Closed');
      if (!ymd_(rec.closeOutDate)) setCell_(sh, rec._row, 'closeOutDate', today_());
      setCell_(sh, rec._row, 'updatedAt', Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
      closed = true;
    }
    return { ok: true, photoCount: n, closed: closed };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function setCell_(sh, row, col, val) {
  sh.getRange(row, REC_COLS.indexOf(col) + 1).setValue(val);
}

function hseSetStatus(key, id, status, closeOutDate) {
  auth_(key);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    var sh = r.ss.getSheetByName(SH.rec);
    var all = rows_(sh, REC_COLS);
    var rec = null;
    for (var i = 0; i < all.length; i++) if (all[i].id === id) { rec = all[i]; break; }
    if (!rec) throw new Error('找不到這筆紀錄');
    if (['Open', 'Closed'].indexOf(status) < 0) throw new Error('狀態不正確');
    setCell_(sh, rec._row, 'status', status);
    // 結案日期：有指定就用指定的，沒指定就沿用原本的，再沒有才給今天
    setCell_(sh, rec._row, 'closeOutDate',
      status === 'Closed' ? (ymd_(closeOutDate) || ymd_(rec.closeOutDate) || today_()) : '');
    setCell_(sh, rec._row, 'updatedAt', Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function hseDelete(key, id) {
  auth_(key);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    var sh = r.ss.getSheetByName(SH.rec);
    var all = rows_(sh, REC_COLS);
    for (var i = 0; i < all.length; i++) {
      if (all[i].id === id) { setCell_(sh, all[i]._row, 'deleted', '1'); return { ok: true }; }
    }
    throw new Error('找不到這筆紀錄');
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

function hseDeletePhoto(key, photoId) {
  auth_(key);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    var sh = r.ss.getSheetByName(SH.pho);
    var all = rows_(sh, PHO_COLS);
    for (var i = 0; i < all.length; i++) {
      if (all[i].id === photoId) {
        sh.getRange(all[i]._row, PHO_COLS.indexOf('deleted') + 1).setValue('1');
        try { DriveApp.getFileById(all[i].fileId).setTrashed(true); } catch (e) { }
        return { ok: true };
      }
    }
    throw new Error('找不到這張照片');
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

/* ============================ 逾期通知承包商 ============================ */

/**
 * 寄信由承包商回報那支 GAS 負責（它本來就有寄信權限）；這裡只負責每天早上 8 點叫它一次。
 * 這樣主系統不用多要一個寄信權限，也就不必重新授權。
 */
var CONTRACTOR_URL = 'https://script.google.com/macros/s/AKfycbxudeT6PVO69kzOb0sEbeADyTpcMeExayzfZpKxRzRbxRh8k3EMLghjawUagGhzWJYnZA/exec';
var OVERDUE_KEY = 'nmdc-hse-overdue-2026';

function overdueDaily() {
  var res = UrlFetchApp.fetch(CONTRACTOR_URL + '?act=overdue&key=' + OVERDUE_KEY, { muteHttpExceptions: true });
  console.log('overdue mail: ' + res.getResponseCode() + ' ' + res.getContentText().slice(0, 500));
}

function syncOverdueTrigger_(on) {
  var have = ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'overdueDaily'; });
  if (on && have.length === 1) return;
  have.forEach(function (t) { ScriptApp.deleteTrigger(t); });
  if (on) ScriptApp.newTrigger('overdueDaily').timeBased().everyDays(1).atHour(8).inTimezone(TZ).create();
}

/** 寫入設定工作表（只收 DEFAULTS 有的鍵） */
function cfgSet_(ss, obj) {
  var sh = ss.getSheetByName(SH.cfg);
  var n = sh.getLastRow();
  var map = {};
  if (n > 1) {
    sh.getRange(2, 1, n - 1, 2).getValues().forEach(function (row, i) {
      if (row[0]) map[row[0]] = i + 2;
    });
  }
  Object.keys(obj || {}).forEach(function (k) {
    if (!DEFAULTS.hasOwnProperty(k)) return;
    var v = JSON.stringify(obj[k]);
    if (map[k]) sh.getRange(map[k], 2).setValue(v);
    else { sh.appendRow([k, v]); map[k] = sh.getLastRow(); }
  });
}

function hseSaveConfig(key, obj) {
  auth_(key);
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var r = ensure_();
    // 承攬商、工作內容一律以 Smartsheet 為準（smSyncLists_），設定頁送來的不覆寫
    obj = obj || {};
    delete obj.operations;
    if (PropertiesService.getScriptProperties().getProperty(SM_LISTS_OK)) delete obj.contractors;
    cfgSet_(r.ss, obj);
    var cfg = cfg_(r.ss);
    var trig = '';
    try { syncOverdueTrigger_(!!cfg.overdueMail); } catch (e) { trig = String(e.message || e); }
    return { ok: true, config: cfg, triggerError: trig };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  } finally {
    lock.releaseLock();
  }
}

/* ============================ 上傳到 Smartsheet ============================ */

// SOC sheet。權杖存在指令碼屬性，由設定頁寫入、不回傳給前端，也不放進程式碼
var SM_API = 'https://api.smartsheet.com/2.0';
var SM_SHEET_ID = '7938958622150532';
var SM_TOKEN_KEY = 'HSE_SM_TOKEN';
var SM_LOCATION = '通霄工區 TungHsiao';
var SM_GOOD = '優點';
var SM_PHOTO_RE = /^(before|after)_P[a-z0-9]+\.jpg$/;   // 只管理系統自己上傳的附件，手動加的不動
var SM_MAX_MS = 300000;   // GAS 單次最多 6 分鐘，留時間收尾；剩下的照片再上傳一次會補齊
var SM_COL = {
  name: '姓名', company: '所屬公司', date: '填寫日期', obsType: '觀察種類', contractor: '觀察到的承攬商',
  location: '地點', operation: '工作內容', hazard: '危害種類', desc: '請描述', solved: '問題已經解決',
  measure: '改善措施', responsible: '改善人員', improved: '改善日期', duration: '改善天數'
};

function smFetch_(token, method, path, opt) {
  opt = opt || {};
  var o = { method: method, muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + token } };
  if (opt.json) { o.contentType = 'application/json'; o.payload = JSON.stringify(opt.json); }
  if (opt.blob) {
    o.contentType = 'image/jpeg';
    o.headers['Content-Disposition'] = 'attachment; filename="' + opt.name + '"';
    o.payload = opt.blob.getBytes();
  }
  for (var i = 0; ; i++) {
    var res = UrlFetchApp.fetch(SM_API + path, o), code = res.getResponseCode();
    if (code === 429 && i < 3) { Utilities.sleep(20000); continue; }   // 附件每分鐘約 30 個的限制
    var txt = res.getContentText(), j = {};
    try { j = JSON.parse(txt || '{}'); } catch (e) { }
    if (code >= 200 && code < 300) return j;
    var err = new Error('Smartsheet ' + code + '：' + (j.message || String(txt).slice(0, 200)));
    err.smCode = j.errorCode;
    throw err;
  }
}

function smCols_(token) {
  var list = smFetch_(token, 'GET', '/sheets/' + SM_SHEET_ID + '/columns?includeAll=true').data || [];
  var out = {};
  Object.keys(SM_COL).forEach(function (k) {
    var c = list.filter(function (x) { return String(x.title).indexOf(SM_COL[k]) === 0; })[0];
    if (!c) throw new Error('Smartsheet 找不到欄位：' + SM_COL[k]);
    out[k] = c;
  });
  return out;
}

function smKey_(s) { return String(s || '').replace(/／/g, '/').replace(/\s+/g, '').toLowerCase(); }

/** 兩邊寫法不完全一樣（海義Hi-E／海義 HiE、警示／標示／警示/標示）：先比中文，沒有中文再比英文；都對不到就照原文寫入 */
function smPick_(options, v) {
  if (!v) return '';
  var zh = smKey_(String(v).replace(/[A-Za-z].*$/, ''));
  var en = smKey_(String(v).replace(/^[^A-Za-z]*/, '')).replace(/-/g, '');
  var hit = (options || []).filter(function (o) { return zh && smKey_(o).indexOf(zh) === 0; })[0];
  if (!hit) hit = (options || []).filter(function (o) { return en && smKey_(o).replace(/-/g, '').indexOf(en) >= 0; })[0];
  return hit || v;
}

function smCells_(rec, cols) {
  // 優點沒有改善項目，改善欄位留空（與 SOC sheet 既有資料一致）
  var good = String(rec.obsType).indexOf(SM_GOOD) === 0;
  var closed = !good && status_(rec.status) === 'Closed';
  var improved = closed ? ymd_(rec.closeOutDate) : '';
  var hazard = String(rec.hazard || '').indexOf(SM_GOOD) === 0 ? '' : rec.hazard;
  var cells = [];
  var put = function (k, v) { cells.push({ columnId: cols[k].id, value: v, strict: false }); };
  put('name', String(rec.reporter || ''));
  put('company', 'NMDC');
  put('date', ymd_(rec.date));
  put('obsType', rec.obsType);
  put('contractor', smPick_(cols.contractor.options, rec.contractor));
  put('location', SM_LOCATION);
  put('operation', rec.operation);
  put('hazard', smPick_(cols.hazard.options, hazard));
  put('desc', String(rec.obsEn || rec.obsZh || ''));
  put('solved', closed);
  put('measure', good ? '' : String(rec.recEn || rec.recZh || ''));
  put('responsible', good ? '' : smPick_(cols.responsible.options, rec.actionBy || rec.contractor));
  put('improved', improved);
  if (improved) cells.push({
    columnId: cols.duration.id,
    formula: '=[' + cols.improved.title + ']@row - [' + cols.date.title + ']@row + 1'
  });
  else put('duration', '');
  return cells;
}

/** 已上傳過就更新同一列；那一列在 Smartsheet 被刪掉（1006）才新增 */
function smUpsertRow_(token, rec) {
  var cells = smCells_(rec, smCols_(token));
  var path = '/sheets/' + SM_SHEET_ID + '/rows';
  var old = String(rec.smRowId || '').replace(/^S/, '');
  if (old) {
    try {
      smFetch_(token, 'PUT', path, { json: [{ id: Number(old), cells: cells }] });
      return old;
    } catch (e) {
      if (e.smCode !== 1006) throw e;
    }
  }
  return String(smFetch_(token, 'POST', path, { json: [{ toBottom: true, cells: cells }] }).result[0].id);
}

function smSyncPhotos_(token, rowId, photos, started) {
  var path = '/sheets/' + SM_SHEET_ID + '/rows/' + rowId + '/attachments';
  var have = {}, want = {}, out = { added: 0, removed: 0, left: 0 };
  (smFetch_(token, 'GET', path + '?includeAll=true').data || []).forEach(function (a) {
    if (SM_PHOTO_RE.test(a.name)) have[a.name] = a.id;
  });
  ['before', 'after'].forEach(function (kind) {
    photos.filter(function (p) { return p.kind === kind; }).forEach(function (p) {
      var name = kind + '_' + p.id + '.jpg';
      want[name] = 1;
      if (have[name]) return;
      if (Date.now() - started > SM_MAX_MS) { out.left++; return; }
      smFetch_(token, 'POST', path, { blob: DriveApp.getFileById(p.fileId).getBlob(), name: name });
      out.added++;
    });
  });
  // 系統裡刪掉的照片，Smartsheet 也拿掉
  Object.keys(have).forEach(function (name) {
    if (want[name]) return;
    smFetch_(token, 'DELETE', '/sheets/' + SM_SHEET_ID + '/attachments/' + have[name]);
    out.removed++;
  });
  return out;
}

/** 一次一筆，前端逐筆呼叫，才顯示得出進度，也不會碰到 GAS 的時間上限 */
function hseSmUpload(key, id, obsType, operation) {
  auth_(key);
  var started = Date.now();
  try {
    var token = PropertiesService.getScriptProperties().getProperty(SM_TOKEN_KEY);
    if (!token) throw new Error('尚未設定 Smartsheet 權杖');
    if (!obsType || !operation) throw new Error('請選擇觀察種類與工作內容');
    var r = ensure_(), sh = r.ss.getSheetByName(SH.rec), rec = null, rowId;
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var all = rows_(sh, REC_COLS);
      for (var i = 0; i < all.length; i++) if (all[i].id === id) { rec = all[i]; break; }
      if (!rec) throw new Error('找不到這筆紀錄');
      rec.obsType = obsType;
      rec.operation = operation;
      setCell_(sh, rec._row, 'obsType', obsType);
      setCell_(sh, rec._row, 'operation', operation);
      rowId = smUpsertRow_(token, rec);
      // 列 ID 有 16 位數，試算表只保留 15 位，加前綴存成文字
      setCell_(sh, rec._row, 'smRowId', 'S' + rowId);
    } finally {
      lock.releaseLock();
    }
    var res = smSyncPhotos_(token, rowId, photosByRecord_(r.ss)[id] || [], started);
    if (res.left) return { ok: false, error: '還有 ' + res.left + ' 張照片沒傳完，再上傳一次會補齊' };
    setCell_(sh, rec._row, 'smAt', Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
    return { ok: true, added: res.added, removed: res.removed };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/* ---- 承攬商、工作內容清單跟 SOC sheet 的下拉選項同步 ---- */
var SM_LISTS_TRY = 'HSE_SM_LISTS_TRY';   // 上次嘗試（失敗也算，一小時內不再自動試）
var SM_LISTS_OK = 'HSE_SM_LISTS_OK';     // 上次成功同步的時間（設定頁顯示）
var SM_LISTS_MS = 3600000;
var SM_KEEP = ['NMDC'];   // 系統自己用的選項，Smartsheet 沒有也保留

/**
 * 清單直接用 Smartsheet 的寫法；舊名稱（例如 Hi-E → 海義Hi-E）用 smPick_ 對得到的，
 * 舊紀錄的承包商欄位和承包商信箱設定一起改名。force＝設定頁手動更新（錯誤要丟出去給前端看）。
 */
function smSyncLists_(ss, force) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty(SM_TOKEN_KEY);
  if (!token) { if (force) throw new Error('尚未設定 Smartsheet 權杖'); return null; }
  if (!force && Date.now() - Number(props.getProperty(SM_LISTS_TRY) || 0) < SM_LISTS_MS) return null;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(force ? 30000 : 3000)) { if (force) throw new Error('系統忙碌中，請稍後再試'); return null; }
  try {
    props.setProperty(SM_LISTS_TRY, String(Date.now()));
    var cols = smCols_(token);
    var clean = function (a) { var seen = {}; return (a || []).map(function (x) { return String(x).trim(); }).filter(function (x) { return x && !seen[x] && (seen[x] = 1); }); };
    var cons = clean(cols.contractor.options), ops = clean(cols.operation.options);
    if (!cons.length || !ops.length) throw new Error('Smartsheet 的「觀察到的承攬商」或「工作內容」沒有下拉選項');
    var cfg = cfg_(ss), ren = {};
    (cfg.contractors || []).forEach(function (c) {
      if (cons.indexOf(c) >= 0) return;
      if (SM_KEEP.indexOf(c) >= 0) { cons.push(c); return; }
      var hit = smPick_(cons, c);
      if (hit !== c && cons.indexOf(hit) >= 0) ren[c] = hit;
    });
    var em = {};
    Object.keys(cfg.contractorEmails || {}).forEach(function (c) {
      var to = ren[c] || c;
      if (cons.indexOf(to) >= 0 && !em[to]) em[to] = cfg.contractorEmails[c];
    });
    cfgSet_(ss, { contractors: cons, operations: ops, contractorEmails: em });
    if (Object.keys(ren).length) {
      var sh = ss.getSheetByName(SH.rec), n = sh.getLastRow(), ci = REC_COLS.indexOf('contractor') + 1;
      if (n > 1) {
        var v = sh.getRange(2, ci, n - 1, 1).getValues(), hit = false;
        v.forEach(function (r) { if (ren[r[0]]) { r[0] = ren[r[0]]; hit = true; } });
        if (hit) sh.getRange(2, ci, n - 1, 1).setValues(v);
      }
    }
    var at = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
    props.setProperty(SM_LISTS_OK, at);
    return { contractors: cons.length, operations: ops.length, renamed: ren, at: at };
  } finally {
    lock.releaseLock();
  }
}

/** 設定頁「從 Smartsheet 更新」 */
function hseSmSyncLists(key) {
  auth_(key);
  try {
    var r = ensure_();
    var res = smSyncLists_(r.ss, true);
    res.ok = true;
    res.config = cfg_(r.ss);
    return res;
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

function hseSmSetToken(key, token) {
  auth_(key);
  try {
    token = String(token || '').trim();
    if (!token) throw new Error('請貼上權杖');
    smFetch_(token, 'GET', '/sheets/' + SM_SHEET_ID + '/columns?pageSize=1');
    PropertiesService.getScriptProperties().setProperty(SM_TOKEN_KEY, token);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/* ============================ 報告產生 ============================ */

/**
 * 主表實際是 8 欄，但看起來是範本的 7 欄：
 * RECOMMENDATIONS（241.9pt）被拆成 111.5 + 130.4 兩欄，表頭與每一筆資料列都再合併回一格。
 * 這樣做唯一的目的，是讓照片列可以剛好切在整張表的正中央（左右各 382.4pt）——
 * Google 文件只能沿著既有欄線合併，原本的 7 欄沒有一條落在中線上。
 */
var COL_W = [28.4, 242.5, 111.5, 130.4, 61, 56.7, 63.8, 70.5];   // pt，合計 764.8＝範本表寬
var NCOL = COL_W.length;
var REC_C = 2;        // RECOMMENDATIONS 的第一欄（與第 3 欄合併）
var RIGHT_C = 3;      // 照片列右半邊的第一欄；左半邊是 0..2
var SITE = 'NMDC 通霄工區';
var HDR_BG = '#f2f2f2';
var NAVY = '#002038';
var FONT = 'Arial';

/** ids：前端勾選的紀錄 id；有給就只放當天有勾的那幾筆，沒給就是當天全部。 */
function hseBuildReport(key, date, ids) {
  auth_(key);
  var lock = LockService.getScriptLock();
  lock.waitLock(120000);
  try {
    var r = ensure_();
    var ss = r.ss;
    var d = ymd_(date) || today_();
    var cfg = cfg_(ss);

    var all = rows_(ss.getSheetByName(SH.rec), REC_COLS);
    var recs = all.filter(function (x) { return ymd_(x.date) === d; });
    if (!recs.length) throw new Error(d + ' 當天沒有巡查紀錄，無法產生報告');
    var pick = (ids || []).map(String);
    if (pick.length) {
      recs = recs.filter(function (x) { return pick.indexOf(String(x.id)) >= 0; });
      if (!recs.length) throw new Error('勾選的項目都不在 ' + d + '，請換日期或清除勾選');
    }
    var part = pick.length ? recs.length : 0;
    recs.sort(function (a, b) {
      var t = hm_(a.time).localeCompare(hm_(b.time));
      return t !== 0 ? t : String(a.createdAt).localeCompare(String(b.createdAt));
    });
    var pmap = photosByRecord_(ss);

    // 勾選版跟全部版分開保存：只有重產全部版時才汰換當天舊的全部版
    if (!part) trashOld_(ss, d);

    var built = buildDoc_(d, recs, pmap, cfg, r.reportId, part ? '_部分(' + part + '筆)' : '');
    var files = exportDoc_(built.docId, built.name, r.reportId);

    var sh = ss.getSheetByName(SH.rep);
    sh.appendRow([d, built.docId, files.pdfId, files.docxId,
      Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'), part || '']);

    return {
      ok: true,
      date: d,
      count: recs.length,
      partial: !!part,
      name: built.name,
      docUrl: 'https://docs.google.com/document/d/' + built.docId + '/edit',
      pdfUrl: 'https://drive.google.com/file/d/' + files.pdfId + '/view',
      pdfDownload: 'https://drive.google.com/uc?export=download&id=' + files.pdfId,
      docxDownload: 'https://drive.google.com/uc?export=download&id=' + files.docxId,
      merged: built.merged
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err), stack: String(err && err.stack || '') };
  } finally {
    lock.releaseLock();
  }
}

/**
 * 區間匯出做完後，把那幾天的 PDF／Word 打包成一個 ZIP 放在報告資料夾。
 * 只收報告資料夾裡的檔案；超過 Apps Script 的 50MB blob 上限時先拿掉 Word，只打包 PDF。
 */
var ZIP_MAX = 45 * 1024 * 1024;
function hseZipReports(key, ids, from, to) {
  auth_(key);
  try {
    var r = ensure_();
    var pdfs = [], docs = [], size = { pdf: 0, doc: 0 };
    (ids || []).forEach(function (id) {
      if (!id) return;
      var f = DriveApp.getFileById(String(id));
      var ps = f.getParents(), ok = false;
      while (ps.hasNext()) if (ps.next().getId() === r.reportId) ok = true;
      if (!ok) return;
      var isPdf = f.getMimeType() === MimeType.PDF;
      (isPdf ? pdfs : docs).push(f.getBlob().setName(f.getName()));
      size[isPdf ? 'pdf' : 'doc'] += f.getSize();
    });
    if (!pdfs.length && !docs.length) throw new Error('沒有可打包的報告檔');
    var pdfOnly = size.pdf + size.doc > ZIP_MAX;
    if (pdfOnly && size.pdf > ZIP_MAX) throw new Error('報告檔太大（超過 45MB），無法打包，請縮短區間');
    var blobs = pdfOnly ? pdfs : pdfs.concat(docs);

    var name = 'HSE Walkthrough Inspection_' + ymd_(from) + '~' + ymd_(to) + '.zip';
    var folder = DriveApp.getFolderById(r.reportId);
    var old = folder.getFilesByName(name);
    while (old.hasNext()) old.next().setTrashed(true);
    var zf = folder.createFile(Utilities.zip(blobs, name));
    try { zf.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
    return {
      ok: true, name: name, pdfOnly: pdfOnly,
      zipDownload: 'https://drive.google.com/uc?export=download&id=' + zf.getId()
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

function trashOld_(ss, date) {
  var sh = ss.getSheetByName(SH.rep);
  var n = sh.getLastRow();
  if (n < 2) return;
  var vals = sh.getRange(2, 1, n - 1, REP_COLS.length).getValues();
  var keep = [];
  vals.forEach(function (row) {
    if (ymd_(row[0]) === date && !row[5]) {
      [row[1], row[2], row[3]].forEach(function (id) {
        if (id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (e) { } }
      });
    } else if (row[0]) keep.push(row);
  });
  sh.getRange(2, 1, n - 1, REP_COLS.length).clearContent();
  if (keep.length) sh.getRange(2, 1, keep.length, REP_COLS.length).setValues(keep);
}

function buildDoc_(date, recs, pmap, cfg, reportFolderId, suffix) {
  var name = 'HSE Walkthrough Inspection_' + date + (suffix || '');
  var doc = DocumentApp.create(name);
  var docId = doc.getId();
  try { DriveApp.getFileById(docId).moveTo(DriveApp.getFolderById(reportFolderId)); } catch (e) { }

  var body = doc.getBody();
  body.setPageWidth(842).setPageHeight(595)
    .setMarginTop(31).setMarginBottom(36).setMarginLeft(22).setMarginRight(27);

  /* ---- 表頭 ---- */
  // 時間只用來排序當天的紀錄，不印在報告上
  // 巡查成員是固定班底，不隨每筆紀錄變動；順序照設定裡的清單
  var roster = (cfg.members && cfg.members.length) ? cfg.members : DEFAULTS.members;
  // 承包商自己填的紀錄，填報人也列進巡查成員（附承包商名稱），同名只列一次
  var extra = [];
  recs.forEach(function (x) {
    if (x.source !== 'contractor' || !x.reporter) return;
    var nm = String(x.reporter).trim() + (x.contractor ? ' (' + String(x.contractor).trim() + ')' : '');
    if (extra.indexOf(nm) < 0 && roster.indexOf(String(x.reporter).trim()) < 0) extra.push(nm);
  });
  var members = roster.concat(extra).join(', ');
  var project = recs[0].project || cfg.project || DEFAULTS.project;

  var hdr = doc.getHeader() || doc.addHeader();
  var ht = hdr.appendTable([[BLANK, BLANK, BLANK]]);
  ht.setBorderWidth(0);
  ht.setColumnWidth(0, 150).setColumnWidth(1, 400).setColumnWidth(2, 240);

  var logoCell = ht.getCell(0, 0);
  logoCell.setPaddingTop(2).setPaddingBottom(2).setPaddingLeft(2).setPaddingRight(2);
  try {
    var logo = Utilities.newBlob(Utilities.base64Decode(LOGO_B64), 'image/png', 'nmdc.png');
    var im = firstPara_(logoCell).appendInlineImage(logo);
    im.setWidth(134).setHeight(45);
  } catch (e) {
    setText_(firstPara_(logoCell), 'NMDC ENERGY', { FONT_SIZE: 11, BOLD: true, FOREGROUND_COLOR: NAVY });
  }
  logoCell.setVerticalAlignment(DocumentApp.VerticalAlignment.CENTER);

  var tc = ht.getCell(0, 1);
  para_(tc, 0, 'NMDC ENERGY', { FONT_SIZE: 11, BOLD: true, FOREGROUND_COLOR: NAVY });
  para_(tc, null, 'HSE INSPECTION walkthrough – ' + project, { FONT_SIZE: 14, BOLD: true, FOREGROUND_COLOR: NAVY });
  para_(tc, null, SITE + ' HSE 現場巡查紀錄', { FONT_SIZE: 12, BOLD: true, FOREGROUND_COLOR: NAVY });
  tc.setVerticalAlignment(DocumentApp.VerticalAlignment.CENTER);
  for (var pi = 0; pi < tc.getNumChildren(); pi++) {
    tc.getChild(pi).asParagraph().setAlignment(DocumentApp.HorizontalAlignment.CENTER);
  }

  var ic = ht.getCell(0, 2);
  para_(ic, 0, 'Project and Location 專案及地點：' + project, { FONT_SIZE: 9 });
  para_(ic, null, 'Date 日期：' + date, { FONT_SIZE: 9 });
  ic.setVerticalAlignment(DocumentApp.VerticalAlignment.CENTER);

  var tm = newPara_(hdr);
  setText_(tm, 'Team Members 巡查成員：' + (members || '—'), { FONT_SIZE: 9, BOLD: true, FOREGROUND_COLOR: NAVY });
  tm.setSpacingBefore(2).setSpacingAfter(2);

  /* ---- 主表 ---- */
  // null＝那一欄只是為了切中線而存在，內容留空，稍後合併進左邊那格
  var head = [['S/N', '項次'], ['OBSERVATIONS', '巡查發現'], ['RECOMMENDATIONS', '改善建議'],
    null, ['ACTION BY', '權責單位'], ['STATUS', '改善狀態'], ['TARGET DATE', '預定完成日期'],
  ['CLOSE- OUT DATE', '結案日期']];
  var blankRow = [];
  for (var bc = 0; bc < NCOL; bc++) blankRow.push(BLANK);

  var grid = [blankRow.slice()];
  var dataRows = [];    // 主表中屬於「資料列」的 row index（含表頭，都要合併 RECOMMENDATIONS）
  var photoRows = [];   // 主表中屬於「照片列」的 row index
  var rowMeta = [];     // 每一列對應的紀錄
  recs.forEach(function (x, i) {
    grid.push(blankRow.slice());
    dataRows.push(grid.length - 1);
    rowMeta.push({ type: 'data', rec: x, sn: i + 1 });
    grid.push(blankRow.slice());
    photoRows.push(grid.length - 1);
    rowMeta.push({ type: 'photo', rec: x, photos: pmap[x.id] || [] });
  });

  var tbl = body.appendTable(grid);
  tbl.setBorderWidth(0.75).setBorderColor('#000000');
  for (var c = 0; c < COL_W.length; c++) tbl.setColumnWidth(c, COL_W[c]);

  // 表頭列
  for (var c2 = 0; c2 < NCOL; c2++) {
    var hc = tbl.getCell(0, c2);
    hc.setBackgroundColor(HDR_BG);
    hc.setVerticalAlignment(DocumentApp.VerticalAlignment.CENTER);
    hc.setPaddingTop(3).setPaddingBottom(3).setPaddingLeft(3).setPaddingRight(3);
    if (head[c2]) setCellMulti_(hc, head[c2], { FONT_SIZE: 9, BOLD: true }, DocumentApp.HorizontalAlignment.CENTER);
    else hc.clear();
  }

  // 資料列 + 照片列
  var rowIdx = 1;
  rowMeta.forEach(function (m) {
    var row = tbl.getRow(rowIdx);
    if (m.type === 'data') {
      fillDataRow_(row, m.rec, m.sn);
    } else {
      fillPhotoRow_(row, m.rec, m.photos);
    }
    rowIdx++;
  });

  /* ---- 分發對象 ---- */
  newPara_(body).setSpacingBefore(6).setSpacingAfter(0);
  var dg = [
    ['Distribution', '分發對象', BLANK, 'Attendees   / HSE file', '與會人員', BLANK],
    ['HSE Representatives', 'HSE 代表', String(cfg.hseRep || BLANK) || BLANK,
      'Section Representative', '部門代表', String(cfg.sectionRep || BLANK) || BLANK]
  ];
  var dt = body.appendTable(dg);
  dt.setBorderWidth(0.75).setBorderColor('#000000');
  var dw = [120, 92, 177, 128, 92, 169];
  for (var dc = 0; dc < dw.length; dc++) dt.setColumnWidth(dc, dw[dc]);
  for (var dr = 0; dr < 2; dr++) {
    for (var dcc = 0; dcc < 6; dcc++) {
      var cell = dt.getCell(dr, dcc);
      cell.setPaddingTop(3).setPaddingBottom(3).setPaddingLeft(4).setPaddingRight(4);
      cell.setVerticalAlignment(DocumentApp.VerticalAlignment.CENTER);
      styleCell_(cell, { FONT_SIZE: 9, BOLD: dcc === 0 || dcc === 3 });
    }
  }

  // 移除 body 最前面的空白段落（DocumentApp.create 會自帶一個）
  try {
    var first = body.getChild(0);
    if (first.getType() === DocumentApp.ElementType.PARAGRAPH &&
      first.asParagraph().getText() === '' && body.getNumChildren() > 1) {
      body.removeChild(first);
    }
  } catch (e) { }

  doc.saveAndClose();

  var merged = mergeCells_(docId, dataRows, photoRows);
  if (merged) tidyMergedCells_(docId);
  return { docId: docId, name: name, merged: merged };
}

function fillDataRow_(row, x, sn) {
  var status = status_(x.status);
  var statusTxt = status === 'Closed' ? 'Closed\n已結案' : 'Open\n開放中';

  // 範本沒有承包商欄也沒有危害種類欄，所以兩個都掛在巡查發現開頭
  var con = String(x.contractor || '').trim();
  var hz = splitBi_(x.hazard);
  var preZh = (con ? '【' + con + '】' : '') + (hz.zh ? '【' + hz.zh + '】' : '');
  var preEn = (con ? '[' + con + ']' : '') + (hz.en ? '[' + hz.en + ']' : '');
  var obsZh = preZh + x.obsZh;
  var obsEn = x.obsEn ? (preEn ? preEn + ' ' + x.obsEn : x.obsEn) : '';

  setCellPlain_(row.getCell(0), String(sn), { FONT_SIZE: 9 }, DocumentApp.HorizontalAlignment.CENTER);
  setCellBilingual_(row.getCell(1), obsZh, obsEn);
  setCellBilingual_(row.getCell(REC_C), x.recZh, x.recEn);
  row.getCell(REC_C + 1).clear();   // 切中線用的空欄，等一下併進 RECOMMENDATIONS
  setCellPlain_(row.getCell(4), String(x.actionBy || ''), { FONT_SIZE: 9 }, DocumentApp.HorizontalAlignment.CENTER);
  setCellMulti_(row.getCell(5), statusTxt.split('\n'), { FONT_SIZE: 9 }, DocumentApp.HorizontalAlignment.CENTER);
  setCellPlain_(row.getCell(6), ymd_(x.targetDate), { FONT_SIZE: 9 }, DocumentApp.HorizontalAlignment.CENTER);
  setCellPlain_(row.getCell(7), ymd_(x.closeOutDate), { FONT_SIZE: 9 }, DocumentApp.HorizontalAlignment.CENTER);

  for (var i = 0; i < NCOL; i++) {
    var c = row.getCell(i);
    c.setPaddingTop(3).setPaddingBottom(3).setPaddingLeft(4).setPaddingRight(4);
    c.setVerticalAlignment(i === 1 || i === REC_C || i === REC_C + 1
      ? DocumentApp.VerticalAlignment.TOP : DocumentApp.VerticalAlignment.CENTER);
  }
}

/**
 * 照片列切成左右兩格：左半（欄 0..2）放 BEFORE、右半（欄 3..7）放 AFTER。
 * 內容先寫進各自那一半的第一格，剩下的格子清空，之後由 mergeCells_ 併起來。
 */
function fillPhotoRow_(row, x, photos) {
  var before = photos.filter(function (p) { return p.kind === 'before'; });
  var after = photos.filter(function (p) { return p.kind === 'after'; });

  fillPhotoHalf_(row.getCell(0), 'BEFORE 改善前 ', '#546e7a', before);
  fillPhotoHalf_(row.getCell(RIGHT_C), 'AFTER 改善後 ', '#1b6e3c', after);

  // 兩個半邊的其餘格子清空（合併後會併進各自的第一格）
  for (var i = 0; i < NCOL; i++) {
    if (i === 0 || i === RIGHT_C) continue;
    var c = row.getCell(i);
    c.clear();
    c.setPaddingTop(0).setPaddingBottom(0).setPaddingLeft(0).setPaddingRight(0);
  }
}

function fillPhotoHalf_(cell, label, color, list) {
  cell.setPaddingTop(3).setPaddingBottom(4).setPaddingLeft(6).setPaddingRight(6);
  cell.setVerticalAlignment(DocumentApp.VerticalAlignment.TOP);
  var p = firstPara_(cell);
  p.setSpacingBefore(0).setSpacingAfter(0).setLineSpacing(1);
  appendGroup_(p, label, color, list);
}

var PHOTO_H = 100;   // pt，並排時的照片高度

function appendGroup_(p, label, color, list) {
  appendStyled_(p, label, { size: 8, bold: true, color: color });
  var n = 0;
  list.forEach(function (ph) {
    if (n >= 4) return;
    try {
      var blob = DriveApp.getFileById(ph.fileId).getBlob();
      var im = p.appendInlineImage(blob);
      var w = im.getWidth(), h = im.getHeight();
      if (h > 0) { im.setHeight(PHOTO_H); im.setWidth(Math.round(w * PHOTO_H / h)); }
      appendStyled_(p, ' ', {});
      n++;
    } catch (e) { }
  });
  if (!n) appendStyled_(p, list.length ? '（照片讀取失敗 unavailable）' : '（尚無照片 none）',
    { size: 8, italic: true, color: '#8a97a5' });
}

/**
 * 接在段落尾端並只替這一段上樣式。
 * 一定要用 Paragraph.appendText（會新增一個 Text 子節點，排在圖片後面）；
 * editAsText() 會略過行內圖片，文字會全部被塞回第一段、圖片被擠到行尾。
 * appendText 有時會與前一段文字合併，所以樣式用位移只套在新加的尾巴上。
 */
function appendStyled_(p, txt, o) {
  if (!txt) return;
  var te = p.appendText(txt);
  var full = te.getText();
  var end = full.length - 1;
  var start = full.length - txt.length;
  if (end < start || start < 0) return;
  te.setFontFamily(start, end, FONT);
  te.setFontSize(start, end, o.size || 8);
  te.setBold(start, end, !!o.bold);
  te.setItalic(start, end, !!o.italic);
  te.setForegroundColor(start, end, o.color || '#1c2732');
}

/* ---- 文字小工具 ---- */

function attrs_(o) {
  var a = {};
  a[DocumentApp.Attribute.FONT_FAMILY] = FONT;
  if (o.FONT_SIZE) a[DocumentApp.Attribute.FONT_SIZE] = o.FONT_SIZE;
  if (o.BOLD !== undefined) a[DocumentApp.Attribute.BOLD] = o.BOLD;
  if (o.ITALIC !== undefined) a[DocumentApp.Attribute.ITALIC] = o.ITALIC;
  if (o.FOREGROUND_COLOR) a[DocumentApp.Attribute.FOREGROUND_COLOR] = o.FOREGROUND_COLOR;
  return a;
}

/**
 * DocumentApp 會對空字串丟「無法插入空白文字元素」，
 * 所以一律先塞一個空白字元再 clear()，永遠不把 '' 交給 API。
 */
var BLANK = ' ';

function newPara_(el) {
  return el.appendParagraph(BLANK).clear();
}

function firstPara_(cell) {
  cell.clear();
  if (cell.getNumChildren() === 0) return newPara_(cell);
  var c = cell.getChild(0);
  if (c.getType() !== DocumentApp.ElementType.PARAGRAPH) return newPara_(cell);
  return c.asParagraph().clear();
}

function setText_(p, txt, o) {
  var s = (txt === null || txt === undefined) ? '' : String(txt);
  if (s === '') p.clear(); else p.setText(s);
  p.setAttributes(attrs_(o || {}));
  p.setSpacingBefore(0).setSpacingAfter(0).setLineSpacing(1.15);
  return p;
}

function para_(cell, childIndex, txt, o) {
  var p = (childIndex === 0) ? firstPara_(cell) : newPara_(cell);
  return setText_(p, txt, o);
}

function setCellPlain_(cell, txt, o, align) {
  var p = setText_(firstPara_(cell), txt, o);
  if (align) p.setAlignment(align);
}

function setCellMulti_(cell, lines, o, align) {
  lines.forEach(function (s, i) {
    var p = (i === 0) ? firstPara_(cell) : newPara_(cell);
    setText_(p, s, o);
    if (align) p.setAlignment(align);
  });
}

function setCellBilingual_(cell, zh, en) {
  var p = setText_(firstPara_(cell), zh, { FONT_SIZE: 9 });
  p.setAlignment(DocumentApp.HorizontalAlignment.LEFT);
  if (en) {
    var p2 = setText_(newPara_(cell), en, { FONT_SIZE: 8, FOREGROUND_COLOR: '#3d4b59' });
    p2.setAlignment(DocumentApp.HorizontalAlignment.LEFT).setSpacingBefore(1);
  }
}

function styleCell_(cell, o) {
  for (var i = 0; i < cell.getNumChildren(); i++) {
    var ch = cell.getChild(i);
    if (ch.getType() === DocumentApp.ElementType.PARAGRAPH) {
      ch.asParagraph().setAttributes(attrs_(o));
      ch.asParagraph().setSpacingBefore(0).setSpacingAfter(0);
    }
  }
}

/**
 * 把 8 欄的實體表格收成看得到的樣子：
 *   表頭列與每一筆資料列 → 合併欄 2、3，變回一格 RECOMMENDATIONS
 *   照片列               → 合併欄 0..2（BEFORE）與欄 3..7（AFTER），切在正中央
 * DocumentApp 無法合併儲存格，只能走 Docs 進階服務。
 * 由下往上、由右往左送，索引才不會跑掉；失敗時整張表維持 8 欄未合併。
 */
function mergeCells_(docId, dataRows, photoRows) {
  try {
    var d = Docs.Documents.get(docId);
    var content = d.body.content || [];
    var tableStart = null;
    for (var i = 0; i < content.length; i++) {
      if (content[i].table) { tableStart = content[i].startIndex; break; }
    }
    if (tableStart === null) return false;

    var plan = [];
    plan.push({ row: 0, col: REC_C, span: 2 });                                  // 表頭
    dataRows.forEach(function (r) { plan.push({ row: r, col: REC_C, span: 2 }); });
    photoRows.forEach(function (r) {
      plan.push({ row: r, col: RIGHT_C, span: NCOL - RIGHT_C });
      plan.push({ row: r, col: 0, span: RIGHT_C });
    });
    plan.sort(function (a, b) { return b.row - a.row || b.col - a.col; });

    var reqs = plan.map(function (m) {
      return {
        mergeTableCells: {
          tableRange: {
            tableCellLocation: {
              tableStartLocation: { index: tableStart },
              rowIndex: m.row,
              columnIndex: m.col
            },
            rowSpan: 1,
            columnSpan: m.span
          }
        }
      };
    });
    Docs.Documents.batchUpdate({ requests: reqs }, docId);
    return true;
  } catch (e) {
    console.warn('mergeCells_ 失敗，表格維持未合併：' + e);
    return false;
  }
}

/**
 * 合併儲存格時，被併掉那幾格的空段落會原封不動接到主格後面，
 * 在 Word 裡就是一排多出來的空行（尤其 AFTER 沒照片時特別明顯）。
 * 這裡把每一格尾端的空段落清掉，每格至少保留一個段落（文件格式要求）。
 */
function tidyMergedCells_(docId) {
  try {
    var doc = DocumentApp.openById(docId);
    var tbls = doc.getBody().getTables();
    if (!tbls.length) return;
    var tbl = tbls[0];
    for (var r = 0; r < tbl.getNumRows(); r++) {
      var row = tbl.getRow(r);
      for (var c = 0; c < row.getNumCells(); c++) {
        var cell = row.getCell(c);
        for (var i = cell.getNumChildren() - 1; i > 0; i--) {
          if (!emptyPara_(cell.getChild(i))) break;
          cell.removeChild(cell.getChild(i));
        }
      }
    }
    doc.saveAndClose();
  } catch (e) {
    console.warn('tidyMergedCells_ 失敗，合併後的空行保留：' + e);
  }
}

/** 段落是不是「真的空的」——只有空白、也沒有夾帶行內圖片。 */
function emptyPara_(el) {
  if (el.getType() !== DocumentApp.ElementType.PARAGRAPH) return false;
  var p = el.asParagraph();
  if (p.getText().trim() !== '') return false;
  for (var i = 0; i < p.getNumChildren(); i++) {
    if (p.getChild(i).getType() === DocumentApp.ElementType.INLINE_IMAGE) return false;
  }
  return true;
}

function exportDoc_(docId, name, reportFolderId) {
  var folder = DriveApp.getFolderById(reportFolderId);
  var pdf = DriveApp.getFileById(docId).getAs(MimeType.PDF).setName(name + '.pdf');
  var pdfFile = folder.createFile(pdf);
  try { pdfFile.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }

  var url = 'https://www.googleapis.com/drive/v3/files/' + docId +
    '/export?mimeType=application%2Fvnd.openxmlformats-officedocument.wordprocessingml.document';
  var res = UrlFetchApp.fetch(url, {
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  var docxId = '';
  if (res.getResponseCode() === 200) {
    var blob = res.getBlob().setName(name + '.docx');
    var f = folder.createFile(blob);
    try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
    docxId = f.getId();
  }
  try { DriveApp.getFileById(docId).setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
  return { pdfId: pdfFile.getId(), docxId: docxId };
}
