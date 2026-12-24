/* ══════════ LCF 吊掛計算書紀錄 — 後端 ══════════
 * 前端：LCF.html（GitHub Pages）
 * 存放：試算表「LCF 吊掛計算書紀錄」＋ 同名雲端資料夾（荷重表照片、計算書 PDF、關鍵吊掛計畫書）
 * 第一次使用：在編輯器執行 setup() 授權並建立試算表／資料夾，再部署。
 *
 * 狀態 status：
 *   draft   草稿（資料未填完整）
 *   stop    不可執行（檢核未通過）
 *   pending 待上傳計畫書（關鍵吊掛，尚未上傳吊掛計畫書／計算書）
 *   closed  已結案
 */
var PROP = PropertiesService.getScriptProperties();
var SHEET = '紀錄';
var HEAD = ['ID', '建立時間', '更新時間', '廠商', '吊掛日期', '起重機操作員', '作業位置', '起重機', 'PTW',
  '關鍵吊掛', '觸發準則', '負荷率%', '狀態', '荷重表照片', '計算書PDF', '吊掛計畫書', '計畫書檔名', '計畫書上傳時間', '表單資料'];
var COL = {};
HEAD.forEach(function (h, i) { COL[h] = i; });
var MAX_PLAN = 25 * 1024 * 1024;

function setup() {
  var r = ensure_();
  Logger.log('試算表：' + r.ss.getUrl());
  Logger.log('資料夾：' + r.folder.getUrl());
}

function ensure_() {
  var folder, ss;
  var fid = PROP.getProperty('FOLDER_ID');
  if (fid) { try { folder = DriveApp.getFolderById(fid); } catch (e) { folder = null; } }
  if (!folder) {
    folder = DriveApp.createFolder('LCF 吊掛計算書紀錄');
    PROP.setProperty('FOLDER_ID', folder.getId());
  }
  var sid = PROP.getProperty('SS_ID');
  if (sid) { try { ss = SpreadsheetApp.openById(sid); } catch (e) { ss = null; } }
  if (!ss) {
    ss = SpreadsheetApp.create('LCF 吊掛計算書紀錄');
    PROP.setProperty('SS_ID', ss.getId());
    try { DriveApp.getFileById(ss.getId()).moveTo(folder); } catch (e) {}
    var sh = ss.getSheets()[0];
    sh.setName(SHEET);
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold').setBackground('#0f2740').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  return { ss: ss, folder: folder, sh: ss.getSheetByName(SHEET) };
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function fmt_(d) {
  return d instanceof Date ? Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd HH:mm') : String(d || '');
}
function dstr_(d) {
  return d instanceof Date ? Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd') : String(d || '');
}
function fileId_(url) {
  var m = String(url || '').match(/[-\w]{25,}/);
  return m ? m[0] : '';
}
function trash_(url) {
  var id = fileId_(url);
  if (id) { try { DriveApp.getFileById(id).setTrashed(true); } catch (e) {} }
}
function saveFile_(folder, b64, mime, name) {
  var blob = Utilities.newBlob(Utilities.base64Decode(b64), mime, name);
  var f = folder.createFile(blob);
  try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) {}
  return f.getUrl();
}
function stripDataUrl_(s) {
  var i = String(s || '').indexOf(',');
  return i > -1 ? s.slice(i + 1) : s;
}
function findRow_(sh, id) {
  var n = sh.getLastRow();
  if (n < 2) return -1;
  var ids = sh.getRange(2, 1, n - 1, 1).getValues();
  for (var i = 0; i < ids.length; i++) if (String(ids[i][0]) === id) return i + 2;
  return -1;
}
function newId_(sh) {
  var p = 'LCF-' + Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMdd') + '-';
  var n = sh.getLastRow(), max = 0;
  if (n > 1) sh.getRange(2, 1, n - 1, 1).getValues().forEach(function (r) {
    var s = String(r[0]);
    if (s.indexOf(p) === 0) max = Math.max(max, parseInt(s.slice(p.length), 10) || 0);
  });
  return p + ('00' + (max + 1)).slice(-3);
}
function summary_(r) {
  return {
    id: r[COL['ID']], created: fmt_(r[COL['建立時間']]), updated: fmt_(r[COL['更新時間']]),
    contractor: r[COL['廠商']], date: dstr_(r[COL['吊掛日期']]), operator: r[COL['起重機操作員']],
    location: r[COL['作業位置']], crane: r[COL['起重機']], ptw: r[COL['PTW']],
    crit: r[COL['關鍵吊掛']] === '是', critWhich: r[COL['觸發準則']], ratio: r[COL['負荷率%']],
    status: r[COL['狀態']], chartUrl: r[COL['荷重表照片']], pdfUrl: r[COL['計算書PDF']],
    planUrl: r[COL['吊掛計畫書']], planName: r[COL['計畫書檔名']], planTime: fmt_(r[COL['計畫書上傳時間']])
  };
}

/* ── GET：list / get ── */
function doGet(e) {
  try {
    var p = (e && e.parameter) || {};
    var x = ensure_(), sh = x.sh;
    if (p.action === 'list') {
      var n = sh.getLastRow();
      var rows = n > 1 ? sh.getRange(2, 1, n - 1, HEAD.length).getValues() : [];
      var list = rows.filter(function (r) { return r[0]; }).map(summary_);
      list.reverse();
      return out_({ ok: true, list: list });
    }
    if (p.action === 'get') {
      var row = findRow_(sh, String(p.id || ''));
      if (row < 0) return out_({ ok: false, error: '找不到紀錄 ' + p.id });
      var r = sh.getRange(row, 1, 1, HEAD.length).getValues()[0];
      var rec = summary_(r), form = {};
      try { form = JSON.parse(r[COL['表單資料']] || '{}'); } catch (err) {}
      var chart = '';
      var cid = fileId_(r[COL['荷重表照片']]);
      if (cid) {
        try {
          var b = DriveApp.getFileById(cid).getBlob();
          chart = 'data:' + b.getContentType() + ';base64,' + Utilities.base64Encode(b.getBytes());
        } catch (err) {}
      }
      return out_({ ok: true, rec: rec, form: form, chart: chart });
    }
    return out_({ ok: true, msg: 'LCF backend' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  }
}

/* ── POST：save / uploadPlan ── */
function doPost(e) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(30000);
    var b = JSON.parse(e.postData.contents);
    var x = ensure_(), sh = x.sh, folder = x.folder;
    if (b.action === 'save') return out_(save_(sh, folder, b));
    if (b.action === 'uploadPlan') return out_(uploadPlan_(sh, folder, b));
    return out_({ ok: false, error: 'unknown action' });
  } catch (err) {
    return out_({ ok: false, error: String(err && err.message || err) });
  } finally {
    try { lock.releaseLock(); } catch (e2) {}
  }
}

function putPlan_(folder, id, plan, oldUrl) {
  var b64 = stripDataUrl_(plan.data);
  if (b64.length * 0.75 > MAX_PLAN) throw new Error('計畫書檔案超過 25 MB');
  trash_(oldUrl);
  var name = String(plan.name || 'plan').replace(/[\\\/:*?"<>|]/g, '-');
  return saveFile_(folder, b64, plan.mime || 'application/octet-stream', id + '_吊掛計畫書_' + name);
}

function save_(sh, folder, b) {
  var m = b.meta || {}, now = new Date();
  var id = String(b.id || ''), row = id ? findRow_(sh, id) : -1;
  var r;
  if (row > 0) {
    r = sh.getRange(row, 1, 1, HEAD.length).getValues()[0];
  } else {
    id = newId_(sh);
    r = HEAD.map(function () { return ''; });
    r[COL['ID']] = id;
    r[COL['建立時間']] = now;
  }
  r[COL['更新時間']] = now;
  r[COL['廠商']] = m.contractor || '';
  r[COL['吊掛日期']] = m.date || '';
  r[COL['起重機操作員']] = m.operator || '';
  r[COL['作業位置']] = m.location || '';
  r[COL['起重機']] = m.crane || '';
  r[COL['PTW']] = m.ptw || '';
  r[COL['關鍵吊掛']] = m.crit ? '是' : '否';
  r[COL['觸發準則']] = m.critWhich || '';
  r[COL['負荷率%']] = (m.ratio === null || m.ratio === undefined) ? '' : m.ratio;

  if (b.chart) {
    trash_(r[COL['荷重表照片']]);
    var mime = (String(b.chart).match(/^data:([^;]+);/) || [])[1] || 'image/jpeg';
    r[COL['荷重表照片']] = saveFile_(folder, stripDataUrl_(b.chart), mime, id + '_荷重表.jpg');
  } else if (b.chartClear) {
    trash_(r[COL['荷重表照片']]);
    r[COL['荷重表照片']] = '';
  }
  if (b.pdf) {
    trash_(r[COL['計算書PDF']]);
    r[COL['計算書PDF']] = saveFile_(folder, b.pdf, 'application/pdf', id + '_吊掛計算書.pdf');
  }
  if (b.plan && b.plan.data) {
    r[COL['吊掛計畫書']] = putPlan_(folder, id, b.plan, r[COL['吊掛計畫書']]);
    r[COL['計畫書檔名']] = b.plan.name || '';
    r[COL['計畫書上傳時間']] = now;
  }
  r[COL['狀態']] = status_(m.status, m.crit, !!r[COL['吊掛計畫書']]);
  r[COL['表單資料']] = JSON.stringify(b.form || {});

  if (row > 0) sh.getRange(row, 1, 1, HEAD.length).setValues([r]);
  else sh.appendRow(r);
  return { ok: true, rec: summary_(r) };
}

/* 前端 m.status：draft / stop / ok（不含計畫書以外的阻擋因素都已通過） */
function status_(s, crit, hasPlan) {
  if (s === 'draft') return 'draft';
  if (s === 'stop') return 'stop';
  if (crit && !hasPlan) return 'pending';
  return 'closed';
}

function uploadPlan_(sh, folder, b) {
  var id = String(b.id || ''), row = findRow_(sh, id);
  if (row < 0) return { ok: false, error: '找不到紀錄 ' + id };
  if (!b.plan || !b.plan.data) return { ok: false, error: '沒有檔案' };
  var r = sh.getRange(row, 1, 1, HEAD.length).getValues()[0];
  var now = new Date();
  r[COL['吊掛計畫書']] = putPlan_(folder, id, b.plan, r[COL['吊掛計畫書']]);
  r[COL['計畫書檔名']] = b.plan.name || '';
  r[COL['計畫書上傳時間']] = now;
  r[COL['更新時間']] = now;
  if (r[COL['狀態']] === 'pending') r[COL['狀態']] = 'closed';
  sh.getRange(row, 1, 1, HEAD.length).setValues([r]);
  return { ok: true, rec: summary_(r) };
}
