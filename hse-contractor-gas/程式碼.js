/**
 * NMDC ENERGY — HSE 承包商安全回報（Contractor HSE Report）
 *
 * 給承包商用的獨立填報頁：打開就能填，看不到巡查系統。
 * 送出後直接寫進「HSE 現場巡查紀錄系統」（hse-walkthrough-gas）同一份試算表與照片資料夾，
 * source 欄標成 contractor，主系統下次載入就看得到；同時寄信通知 NOTIFY 名單。
 *
 * 寫入一律照目標工作表第一列的表頭對欄位，主系統以後往後加欄也不會錯位。
 * 另有「待改善清單」：選承包商列出該公司未結案項目（只給必要欄位），補上改善後照片即結案。
 */

var TZ = 'Asia/Taipei';
// 主系統的試算表與照片資料夾（主系統網址加 &act=ids 可以查）
var SS_ID = '1IX1HEYawggWckrna-KXreql1PaGCT2B_F88HUC081wk';
var PHOTO_ID = '16r0BfZD8S1u7ijhf4-qurHZ7tSIxUDbM';
var MAIN_URL = 'https://script.google.com/macros/s/AKfycbxxfb4fozcpxhpmVBwatua8n_kY7FfKWCJ_0CyXmno0FQB73VneOVLkPRIVqqq7mxRtZA/exec?k=nmdc-hse-2026-key';
// 預設通知名單；主系統 ⚙ 設定的「通知信收件人」（Settings 的 notifyTo）有填就改用那份，見 notifyTo_()
var NOTIFY = [
  'jin.wang@nmdc-group.com',
  'raymond.huang@nmdc-group.com',
  'ben.cheng@nmdc-group.com',
  'elson.liu@nmdc-group.com',
  'paul.tong@nmdc-group.com'
];
var SITE = 'NMDC 通霄工區';
var CONTRACTOR_PAGE = 'https://script.google.com/macros/s/AKfycbxudeT6PVO69kzOb0sEbeADyTpcMeExayzfZpKxRzRbxRh8k3EMLghjawUagGhzWJYnZA/exec';
// 業主自己不是承包商，不出現在承包商的選項裡
var HIDE_CONTRACTORS = ['NMDC'];
var MAX_PHOTOS = 6;
var MAX_LEN = 2000;

function doGet(e) {
  var q = (e && e.parameter) || {};
  if (q.act === 'overdue') {
    var od;
    try {
      if (q.key !== OVERDUE_KEY) throw new Error('unauthorized');
      od = overdueRun_(q.force === '1');
    } catch (err) { od = { ok: false, error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(od)).setMimeType(ContentService.MimeType.JSON);
  }
  if (q.act === 'wtnotify') {
    var wn;
    try {
      if (q.key !== OVERDUE_KEY) throw new Error('unauthorized');
      wn = wtNotify_(String(q.id || ''), q.close === '1');
    } catch (err) { wn = { ok: false, error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(wn)).setMimeType(ContentService.MimeType.JSON);
  }
  if (q.act === 'overduepreview') {
    var pv;
    try {
      if (q.key !== TEST_KEY) throw new Error('unauthorized');
      if (notifyTo_().indexOf(String(q.to || '')) < 0) throw new Error('收件人不在通知名單內');
      pv = overdueRun_(false, String(q.to));
    } catch (err) { pv = { ok: false, error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(pv)).setMimeType(ContentService.MimeType.JSON);
  }
  if (q.act === 'digesttest') {
    var dg;
    try {
      if (q.key !== TEST_KEY) throw new Error('unauthorized');
      if (notifyTo_().indexOf(String(q.to || '')) < 0 && String(q.to || '') !== DIGEST_TEST_TO) throw new Error('收件人不在通知名單內');
      dg = digestRun_({ previewTo: String(q.to), asContractor: String(q.co || '') });
    } catch (err) { dg = { ok: false, error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(dg)).setMimeType(ContentService.MimeType.JSON);
  }
  if (q.act === 'testmail') {
    var out;
    try {
      if (q.key !== TEST_KEY) throw new Error('unauthorized');
      out = testMail_(String(q.to || ''));
    } catch (err) { out = { ok: false, error: String(err && err.message || err) }; }
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  }
  var t = HtmlService.createTemplateFromFile('頁面');
  t.LOGO = LOGO_B64;
  // 放進 <script> 裡，先把 "</" 拆開免得提早結束標籤
  var cfg = publicCfg_();
  // 逾期通知信的按鈕帶 ?tab=todo&co=承包商，直接打開那家的待改善清單（c 是 GAS 保留參數，用了會 400）
  cfg.open = { tab: q.tab === 'todo' ? 'todo' : '', c: clip_(q.co).slice(0, 60) };
  cfg.hazTh = hazTh_(cfg.hazards);
  t.CFG = JSON.stringify(cfg).replace(/<\//g, '<\\/');
  return t.evaluate()
    .setTitle('NMDC 承包商安全回報 Contractor HSE Report')
    .addMetaTag('viewport', 'width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/** 危害種類的泰文名稱（泰文介面用）：一次整批翻，快取 6 小時；主系統設定改了清單，key 跟著變就會重翻。 */
function hazTh_(list) {
  list = list || [];
  if (!list.length) return [];
  var key = 'hazTh_' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, list.join('|'), Utilities.Charset.UTF_8));
  var cache = CacheService.getScriptCache();
  try { var hit = cache.get(key); if (hit) return JSON.parse(hit); } catch (e) { }
  try {
    // 清單是「中文 English」：拿英文那半去翻，沒有英文就翻整串
    var src = list.map(function (h) { var i = String(h).search(/[A-Za-z]/); return (i > 0 ? h.slice(i) : h).trim(); });
    var out = LanguageApp.translate(src.join('\n'), 'en', 'th').split('\n').map(function (x) { return x.trim(); });
    if (out.length !== list.length) return [];
    cache.put(key, JSON.stringify(out), 21600);
    return out;
  } catch (e) { return []; }
}

/** 第一次部署後在編輯器執行一次，完成授權（不然匿名訪客會拿到 403）。 */
function setup() {
  var ss = SpreadsheetApp.openById(SS_ID);
  DriveApp.getFolderById(PHOTO_ID).getName();
  Logger.log('OK：' + ss.getName() + '／寄信額度剩 ' + MailApp.getRemainingDailyQuota());
}

/** 承包商頁只需要承包商清單、危害種類與專案名稱，其餘設定不外流。 */
function publicCfg_() {
  var out = { contractors: [], hazards: [], project: 'MFY', contractorDays: 3 };
  try {
    var sh = SpreadsheetApp.openById(SS_ID).getSheetByName('Settings');
    var n = sh.getLastRow();
    if (n > 1) {
      sh.getRange(2, 1, n - 1, 2).getValues().forEach(function (r) {
        if (['contractors', 'hazards', 'project', 'contractorDays'].indexOf(r[0]) < 0) return;
        try { out[r[0]] = JSON.parse(r[1]); } catch (e) { out[r[0]] = r[1]; }
      });
    }
  } catch (e) { }
  out.contractors = (out.contractors || []).filter(function (c) { return HIDE_CONTRACTORS.indexOf(c) < 0; });
  return out;
}

/** 泰國夥伴可以直接打泰文：有泰文字就當泰文翻，否則當中文。 */
function isThai_(s) { return /[฀-๿]/.test(s); }
function cTranslate(text) {
  try {
    var s = clip_(text);
    if (!s) return { ok: true, text: '' };
    return { ok: true, text: LanguageApp.translate(s, isThai_(s) ? 'th' : 'zh-TW', 'en') };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

function days_(cfg) { var n = parseInt(cfg.contractorDays, 10); return n > 0 && n <= 60 ? n : 3; }
function addDays_(ymd, n) {
  var p = ymd.split('-');
  return Utilities.formatDate(new Date(+p[0], +p[1] - 1, +p[2] + n, 12), TZ, 'yyyy-MM-dd');
}
function thToZh_(s) {
  if (!isThai_(s)) return s;
  try { return clip_(LanguageApp.translate(s, 'th', 'zh-TW') + '\n（泰文原文）' + s); } catch (e) { return s; }
}
function clip_(v) { return String(v == null ? '' : v).trim().slice(0, MAX_LEN); }
function newId_(p) { return p + Date.now().toString(36) + Math.random().toString(36).substring(2, 7); }
function stamp_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd HH:mm:ss'); }

/** 照表頭對欄位寫一列；表頭沒有的鍵就略過，物件沒有的欄位留白。 */
function appendByHeader_(sh, obj) {
  var head = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  sh.appendRow(head.map(function (h) { return obj.hasOwnProperty(h) ? obj[h] : ''; }));
}

function cSubmit(p) {
  p = p || {};
  try {
    if (p.hp) return { ok: true, id: '' };   // 隱藏欄位被填 → 機器人，假裝成功
    var date = clip_(p.date), time = clip_(p.time);
    var reporter = clip_(p.reporter).slice(0, 60);
    var contractor = clip_(p.contractor).slice(0, 60);
    var hazard = clip_(p.hazard).slice(0, 120);
    var obsZh = clip_(p.obsZh), recZh = clip_(p.recZh);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('請選擇日期 Please pick a date');
    if (!/^\d{2}:\d{2}$/.test(time)) time = Utilities.formatDate(new Date(), TZ, 'HH:mm');
    if (!reporter) throw new Error('請填寫填報人 Please enter the reporter');
    if (!contractor) throw new Error('請選擇承包商 Please choose a contractor');
    if (!hazard) throw new Error('請選擇危害種類 Please choose a hazard type');
    if (!obsZh) throw new Error('請填寫巡查發現 Please enter the observation');
    if (!recZh) throw new Error('請填寫改善建議 Please enter the recommendation');

    // 英文欄留白（例如翻譯還沒回來就按送出）就在這裡補翻
    var obsEn = clip_(p.obsEn) || cTranslate(obsZh).text || '';
    var recEn = clip_(p.recEn) || cTranslate(recZh).text || '';
    // 用泰文填的：中文欄放翻好的中文，泰文原文附在後面，HSE 看信跟主系統都看得懂
    obsZh = thToZh_(obsZh); recZh = thToZh_(recZh);

    var cfg = publicCfg_();
    var now = new Date();
    var rec = {
      id: newId_('R'), date: date, time: time, reporter: reporter, members: '',
      project: cfg.project || 'MFY', contractor: contractor, hazard: hazard,
      obsZh: obsZh, obsEn: obsEn, recZh: recZh, recEn: recEn,
      actionBy: '', risk: '', targetDate: addDays_(date, days_(cfg)), status: 'Open', closeOutDate: '',
      createdAt: stamp_(now), updatedAt: stamp_(now), deleted: '', source: 'contractor'
    };
    rec.days = days_(cfg);   // 只給通知信用；表頭沒有這欄，不會寫進試算表

    // 改善後照片是選填；有附就直接結案（跟主系統貼改善後照片一樣），結案日＝今天
    var blobs = [], after = [];
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var ss = SpreadsheetApp.openById(SS_ID);
      var folder = DriveApp.getFolderById(PHOTO_ID);
      var psh = ss.getSheetByName('Photos');
      var save = function (list, kind, out) {
        (list || []).slice(0, MAX_PHOTOS).forEach(function (ph, i) {
          var d = ph && ph.data;
          if (!d || d.length > 4000000) return;
          try {
            var name = date + '_' + rec.id + '_' + kind + '_' + (i + 1) + '.jpg';
            var blob = Utilities.newBlob(Utilities.base64Decode(d), 'image/jpeg', name);
            var f = folder.createFile(blob);
            try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
            appendByHeader_(psh, {
              id: newId_('P'), recordId: rec.id, kind: kind, fileId: f.getId(),
              name: name, createdAt: stamp_(new Date()), deleted: ''
            });
            out.push(blob);
          } catch (e) { }
        });
      };
      save(p.photos, 'before', blobs);
      save(p.photosAfter, 'after', after);
      // 照片先存完再寫紀錄，才知道改善後照片有沒有真的存進去
      if (after.length) { rec.status = 'Closed'; rec.closeOutDate = Utilities.formatDate(now, TZ, 'yyyy-MM-dd'); }
      appendByHeader_(ss.getSheetByName('Records'), rec);
    } finally {
      lock.releaseLock();
    }

    // 通知信改成每天 16:30 彙整一封（dailyDigest），這裡只排進佇列
    queue_('n', rec.id, 'c');
    return { ok: true, id: rec.id, photoCount: blobs.length, afterCount: after.length, queued: true,
      targetDate: rec.targetDate, closed: rec.status === 'Closed' };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/* ===================== 待改善清單：事後補改善後照片結案 ===================== */

function isOpen_(x) { var s = String(x.status || 'Open'); return s !== 'Closed' && s !== 'Pending'; }
function hmOf_(v) {
  return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, 'HH:mm') : String(v || '').trim();
}
function dayDiff_(a, b) {
  var p = a.split('-'), q = b.split('-');
  return Math.round((Date.UTC(+q[0], q[1] - 1, +q[2]) - Date.UTC(+p[0], p[1] - 1, +p[2])) / 86400000);
}
/** NMDC 巡查開的單 contractor 欄常是 NMDC，真正要改善的廠商寫在 actionBy；兩欄任一對上就算這家的。 */
function mine_(x, con) { return String(x.contractor || '').trim() === con || String(x.actionBy || '').trim() === con; }
function checkCon_(c) {
  c = clip_(c).slice(0, 60);
  if (!c || HIDE_CONTRACTORS.indexOf(c) >= 0) throw new Error('請選擇承包商 Please choose a contractor');
  return c;
}

/**
 * 某承包商所有未結案的項目（不分是承包商自己填的還是 NMDC 巡查開的），期限早的排前面。
 * 只回承包商看得到也需要看的欄位；權責單位、風險等級、巡查成員等內部欄位不外流。
 */
function cTodo(contractor) {
  try {
    var con = checkCon_(contractor);
    var ss = SpreadsheetApp.openById(SS_ID);
    var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    var photos = readSheet_(ss, 'Photos');
    var list = readSheet_(ss, 'Records').filter(function (x) {
      return mine_(x, con) && isOpen_(x);
    }).map(function (x) {
      var td = ymdOf_(x.targetDate);
      return {
        id: x.id, date: ymdOf_(x.date), time: hmOf_(x.time), hazard: String(x.hazard || ''),
        obsZh: String(x.obsZh || ''), obsEn: String(x.obsEn || ''), recZh: String(x.recZh || ''), recEn: String(x.recEn || ''),
        targetDate: td, left: td ? dayDiff_(today, td) : null,
        photos: photos.filter(function (p) { return p.recordId === x.id && p.kind === 'before'; }).length
      };
    });
    list.sort(function (a, b) { return (a.targetDate || '9999').localeCompare(b.targetDate || '9999') || a.date.localeCompare(b.date); });
    return { ok: true, contractor: con, items: list };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/** 清單縮圖：回傳該筆第 n 張改善前照片（base64）。只給同一承包商、未結案的紀錄。 */
function cThumb(id, contractor, n) {
  try {
    var con = checkCon_(contractor);
    var ss = SpreadsheetApp.openById(SS_ID);
    var rec = readSheet_(ss, 'Records').filter(function (x) { return x.id === id; })[0];
    if (!rec || !mine_(rec, con) || !isOpen_(rec)) throw new Error('not found');
    var ph = readSheet_(ss, 'Photos').filter(function (p) { return p.recordId === id && p.kind === 'before'; })[+n || 0];
    if (!ph) return { ok: true, data: '' };
    var b = DriveApp.getFileById(ph.fileId).getBlob();
    return { ok: true, data: Utilities.base64Encode(b.getBytes()), type: b.getContentType() || 'image/jpeg' };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

/**
 * 承包商補上改善後照片 → 直接結案（跟主系統貼改善後照片同一套規則），結案日＝今天，並寄信通知 NOTIFY。
 * p = { id, contractor, reporter, photos:[{data}] }
 */
function cClose(p) {
  p = p || {};
  try {
    var con = checkCon_(p.contractor);
    var who = clip_(p.reporter).slice(0, 60);
    if (!who) throw new Error('請填寫填報人 Please enter your name');
    if (!(p.photos || []).length) throw new Error('請附改善後照片 Please add an after photo');
    var now = new Date(), today = Utilities.formatDate(now, TZ, 'yyyy-MM-dd');
    var rec, after = [];
    var lock = LockService.getScriptLock();
    lock.waitLock(30000);
    try {
      var ss = SpreadsheetApp.openById(SS_ID);
      var sh = ss.getSheetByName('Records');
      var v = sh.getDataRange().getValues(), head = v[0], row = -1;
      var col = function (k) { return head.indexOf(k); };
      for (var i = 1; i < v.length; i++) if (v[i][col('id')] === p.id) { row = i; break; }
      if (row < 0 || String(v[row][col('deleted')]) === '1') throw new Error('找不到這筆紀錄 Item not found');
      rec = {};
      head.forEach(function (h, j) { rec[h] = v[row][j]; });
      if (!mine_(rec, con)) throw new Error('找不到這筆紀錄 Item not found');
      if (!isOpen_(rec)) throw new Error('這筆已經結案了 This item is already closed');

      var folder = DriveApp.getFolderById(PHOTO_ID);
      var psh = ss.getSheetByName('Photos');
      var ymd = ymdOf_(rec.date);
      p.photos.slice(0, MAX_PHOTOS).forEach(function (ph, k) {
        var d = ph && ph.data;
        if (!d || d.length > 4000000) return;
        try {
          var name = ymd + '_' + rec.id + '_after_c' + Date.now().toString(36) + '_' + (k + 1) + '.jpg';
          var blob = Utilities.newBlob(Utilities.base64Decode(d), 'image/jpeg', name);
          var f = folder.createFile(blob);
          try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (e) { }
          appendByHeader_(psh, {
            id: newId_('P'), recordId: rec.id, kind: 'after', fileId: f.getId(),
            name: name, createdAt: stamp_(new Date()), deleted: ''
          });
          after.push(blob);
        } catch (e) { }
      });
      if (!after.length) throw new Error('照片存檔失敗，請重試 Photo upload failed, please retry');

      // 只動這三格，其他欄位（主系統可能同時在改）不碰
      var set = function (k, val) { if (col(k) >= 0) sh.getRange(row + 1, col(k) + 1).setValue(val); };
      set('status', 'Closed');
      set('closeOutDate', today);
      set('updatedAt', stamp_(now));
    } finally {
      lock.releaseLock();
    }

    // 結案通知排進每日 16:30 彙整
    queue_('x', rec.id, 'c', who);
    return { ok: true, id: rec.id, afterCount: after.length, closeOutDate: today, queued: true };
  } catch (err) {
    return { ok: false, error: String(err.message || err) };
  }
}

function esc_(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ============================ 通知信 ============================ */

/** 寄通知信；失敗不影響送出（資料已經寫進去了）。 */
function notify_(rec, blobs, after) {
  try {
    var m = buildMail_(rec, blobs, after);
    MailApp.sendEmail(withCc_({
      to: notifyTo_().join(','), subject: m.subject, htmlBody: m.html, body: m.text,
      inlineImages: m.inline, name: 'NMDC HSE 承包商回報'
    }, rec.contractor));
    return true;
  } catch (e) {
    console.error('notify failed: ' + (e && e.message || e));
    return false;
  }
}

/**
 * 主系統（HSE 現場巡查）新增一筆後用 ?act=wtnotify&key=…&id=… 叫這裡寄通知信（主系統沒有寄信權限）。
 * 跟承包商回報同一套版面、同一份 NOTIFY 名單、CC 該承包商；同一筆只寄一次。
 * close＝主系統貼了改善後照片而結案，另寄一封結案信。兩種信都附改善前＋改善後照片。
 */
function wtNotify_(id, close) {
  // 2026-12 起不再即時寄信：排進每日 16:30 彙整（dailyDigest）
  if (!id) throw new Error('缺少紀錄 id');
  queue_(close ? 'x' : 'n', id, 'wt');
  return { ok: true, queued: true, id: id };
}

/** 舊的即時通知（保留給需要時手動用） */
function wtNotifyNow_(id, close) {
  var cache = CacheService.getScriptCache(), ck = 'wtmail_' + (close ? 'close_' : '') + id;
  if (cache.get(ck)) return { ok: true, skipped: 'already sent' };
  var ss = SpreadsheetApp.openById(SS_ID);
  var rec = readSheet_(ss, 'Records').filter(function (x) { return x.id === id; })[0];
  if (!rec) throw new Error('找不到這筆紀錄 ' + id);
  var fmtD = function (v, f) { return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, f) : String(v || ''); };
  var r = {
    id: rec.id, date: fmtD(rec.date, 'yyyy-MM-dd'), time: fmtD(rec.time, 'HH:mm'),
    reporter: rec.reporter || '', contractor: String(rec.contractor || '').trim(), hazard: rec.hazard || '',
    obsZh: rec.obsZh, obsEn: rec.obsEn, recZh: rec.recZh, recEn: rec.recEn,
    actionBy: rec.actionBy || '', risk: rec.risk || '',
    targetDate: fmtD(rec.targetDate, 'yyyy-MM-dd'), status: rec.status, closeOutDate: fmtD(rec.closeOutDate, 'yyyy-MM-dd')
  };
  var photos = readSheet_(ss, 'Photos');
  var pick = function (kind) {
    return photos.filter(function (p) { return p.recordId === id && p.kind === kind; })
      .slice(0, MAX_PHOTOS)
      .map(function (p) { return DriveApp.getFileById(p.fileId).getBlob(); });
  };
  var blobs = pick('before'), after = pick('after');
  var m = buildMail_(r, blobs, after, { wt: true, wtClose: !!close });
  MailApp.sendEmail(withCc_({
    to: notifyTo_().join(','), subject: m.subject, htmlBody: m.html, body: m.text,
    inlineImages: m.inline, name: 'NMDC HSE 現場巡查'
  }, r.contractor));
  cache.put(ck, '1', 21600);
  return { ok: true, id: id, photos: blobs.length, afterPhotos: after.length };
}

/** CC 給該承包商的信箱（主系統 ⚙ 設定的 contractorEmails）；讀不到或沒填就只寄通知名單。 */
function withCc_(opt, contractor) {
  try {
    var to = String(opt.to || '').toLowerCase().split(',');
    var cc = mails_((fullCfg_(SpreadsheetApp.openById(SS_ID)).contractorEmails || {})[String(contractor || '').trim()])
      .filter(function (x) { return to.indexOf(x.toLowerCase()) < 0; });
    if (cc.length) opt.cc = cc.join(',');
  } catch (e) { console.error('contractor cc failed: ' + (e && e.message || e)); }
  return opt;
}

function splitHz_(s) {
  var t = String(s || '').trim();
  var i = t.search(/[A-Za-z]/);
  return i > 0 ? { zh: t.slice(0, i).trim(), en: t.slice(i).trim() } : { zh: t, en: '' };
}

/**
 * 信件版面全部用 table＋行內樣式＋bgcolor：公司信箱多半是 Outlook，
 * 它不吃 div 寬度、漸層和 flex，只有表格排版兩邊都穩。
 */
function buildMail_(rec, blobs, after, opt) {
  opt = opt || {};
  blobs = blobs || []; after = after || [];
  var F = "font-family:'Microsoft JhengHei','PingFang TC','Noto Sans TC',Arial,sans-serif;";
  var hz = splitHz_(rec.hazard);
  // wt：主系統 NMDC 現場巡查新增的紀錄（危害種類可能沒選，標題改用巡查發現）
  if (opt.wt && !hz.zh) hz = { zh: String(rec.obsZh || '').slice(0, 30), en: '' };
  var subject = (opt.test ? '[測試] ' : '') + (opt.wtClose ? '[HSE 巡查結案] ' : opt.wt ? '[HSE 巡查] ' : opt.closer ? '[HSE 承包商結案] ' : '[HSE 承包商回報] ') +
    (rec.contractor || 'NMDC') + '｜' + hz.zh + '｜' + rec.date + ' ' + rec.time;
  var editUrl = MAIN_URL + '&d=' + rec.date + '&e=' + encodeURIComponent(rec.id);
  var dayUrl = MAIN_URL + '&d=' + rec.date;
  var inline = { logo: Utilities.newBlob(Utilities.base64Decode(LOGO_B64), 'image/png', 'nmdc.png') };

  var meta = function (label, val, last) {
    return '<td width="25%" valign="top" style="padding:14px 16px;' + (last ? '' : 'border-right:1px solid #e6ebf1;') + '">' +
      '<div style="' + F + 'font-size:10px;letter-spacing:1.2px;color:#8a97a5;font-weight:700">' + label + '</div>' +
      '<div style="' + F + 'font-size:15px;color:#002038;font-weight:800;margin-top:4px;line-height:1.3">' + esc_(val) + '</div></td>';
  };
  var block = function (zhLabel, enLabel, color, zh, en) {
    return '<tr><td style="padding:22px 28px 0">' +
      '<div style="' + F + 'font-size:11px;letter-spacing:1.5px;font-weight:800;color:' + color + '">' +
      zhLabel + '　<span style="color:#9aa6b2">' + enLabel + '</span></div>' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:8px"><tr>' +
      '<td width="4" bgcolor="' + color + '" style="background:' + color + ';border-radius:2px">&nbsp;</td>' +
      '<td style="padding:2px 0 2px 14px">' +
      '<div style="' + F + 'font-size:16px;line-height:1.65;color:#1c2732;font-weight:600">' + esc_(zh) + '</div>' +
      (en ? '<div style="' + F + 'font-size:13px;line-height:1.55;color:#6b7784;margin-top:4px">' + esc_(en) + '</div>' : '') +
      '</td></tr></table></td></tr>';
  };

  // 照片區：一張就滿版，兩張以上一列兩張。pre＝內嵌圖片代號前綴（p 改善前／q 改善後）
  var gallery = function (list, pre, zhLabel, enLabel, color) {
    if (!list.length) return '';
    var one = list.length === 1, cells = [];
    list.forEach(function (b, i) {
      inline[pre + i] = b;
      cells.push('<td width="' + (one ? '100%' : '50%') + '" valign="top" style="padding:' + (one ? '0 0 12px 0' : (i % 2 ? '0 0 12px 6px' : '0 6px 12px 0')) + '">' +
        '<img src="cid:' + pre + i + '" width="' + (one ? 544 : 266) + '" alt="' + zhLabel + ' ' + (i + 1) + '" ' +
        'style="display:block;width:100%;max-width:' + (one ? 544 : 266) + 'px;height:auto;border-radius:12px;border:1px solid #e3e9f0"></td>');
    });
    var rows = '';
    for (var r = 0; r < cells.length; r += 2) rows += '<tr>' + cells[r] + (cells[r + 1] || (one ? '' : '<td width="50%"></td>')) + '</tr>';
    return '<tr><td style="padding:24px 28px 0">' +
      '<div style="' + F + 'font-size:11px;letter-spacing:1.5px;font-weight:800;color:' + color + '">' + zhLabel +
      '　<span style="color:#9aa6b2">' + enLabel + ' · ' + list.length + '</span></div>' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:10px">' + rows + '</table></td></tr>';
  };
  var pics = gallery(blobs, 'p', '改善前照片', 'BEFORE', '#546e7a') +
    gallery(after, 'q', '改善後照片', 'AFTER', '#1b8a4a');
  var closed = rec.status === 'Closed';
  var todo = opt.wtClose
    ? '<b style="color:#1b6e3c">已補上改善後照片，系統已自動結案</b>（結案日 ' + esc_(rec.closeOutDate || '—') +
      '；原改善期限 ' + esc_(rec.targetDate || '—') + '）<br>如照片不符可按「編輯這一筆」重新開啟。'
    : opt.wt
    ? '<b style="color:#b26a00">改善期限 ' + esc_(rec.targetDate || '—') + '</b>' +
      (rec.actionBy || rec.risk ? '<br>' + [rec.actionBy && '權責單位 ' + esc_(rec.actionBy), rec.risk && '風險等級 ' + esc_(rec.risk)].filter(String).join(' · ') : '')
    : opt.closer
    ? '<b style="color:#1b6e3c">承包商 ' + esc_(opt.closer) + ' 已補上改善後照片，系統已自動結案</b>（結案日 ' + esc_(rec.closeOutDate) +
      '；原改善期限 ' + esc_(rec.targetDate || '—') + '）<br>如照片不符可按「編輯這一筆」重新開啟。'
    : closed
    ? '<b style="color:#1b6e3c">承包商已附改善後照片，系統已自動結案</b>' + (rec.closeOutDate ? '（結案日 ' + esc_(rec.closeOutDate) + '）' : '') +
      '<br>如照片不符可按「編輯這一筆」重新開啟；權責單位 · 風險等級可視需要補填。'
    : '<b style="color:#b26a00">改善期限 ' + esc_(rec.targetDate || '—') + '</b>（預設巡查日起 ' + (rec.days || 3) + ' 天內）' +
      '<br>待 NMDC 補填：權責單位 · 風險等級；期限可在系統內調整。';

  var btn = function (href, label, primary) {
    return '<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>' +
      '<td align="center" bgcolor="' + (primary ? '#00a24a' : '#ffffff') + '" style="border-radius:12px;' +
      (primary ? 'background:#00a24a;' : 'border:1.5px solid #c9d3de;') + '">' +
      '<a href="' + href + '" style="' + F + 'display:block;padding:' + (primary ? '15px' : '12px') + ' 18px;font-size:' + (primary ? '16px' : '14px') +
      ';font-weight:800;letter-spacing:.5px;text-decoration:none;color:' + (primary ? '#ffffff' : '#16324f') + '">' + label + '</a></td></tr></table>';
  };

  var html =
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>' +
    '<body style="margin:0;padding:0;background:#eef2f6">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef2f6" style="background:#eef2f6"><tr>' +
    '<td align="center" style="padding:28px 12px">' +
    (opt.test ? '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px"><tr>' +
      '<td bgcolor="#fff3df" style="' + F + 'background:#fff3df;border:1px solid #f1d9a8;border-radius:10px;padding:10px 16px;font-size:13px;color:#7a4b00">' +
      '⚠ 測試信：內容取自系統內一筆既有紀錄，用來預覽承包商回報的通知信。下方「編輯這一筆」會打開那筆既有紀錄。</td></tr>' +
      '<tr><td height="12" style="font-size:0;line-height:0">&nbsp;</td></tr></table>' : '') +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px">' +
    // 標誌列
    '<tr><td style="padding:0 4px 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td><img src="cid:logo" width="96" height="32" alt="NMDC ENERGY" style="display:block;border:0"></td>' +
    '<td align="right" style="' + F + 'font-size:11px;letter-spacing:2px;color:#7d8ea0;font-weight:700">HSE · ' + esc_(SITE) + '</td>' +
    '</tr></table></td></tr>' +
    // 主卡片
    '<tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e1e7ee;border-radius:18px;overflow:hidden">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
    // 墨藍頁首
    '<tr><td bgcolor="#002038" style="background:#002038;padding:24px 28px 22px;border-radius:18px 18px 0 0">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td valign="top">' +
    '<div style="' + F + 'font-size:11px;letter-spacing:2px;color:#4fd18b;font-weight:800">' + (opt.wtClose ? '現場巡查結案 · WALKTHROUGH CLOSE-OUT' : opt.wt ? '現場巡查 · HSE WALKTHROUGH' : opt.closer ? '承包商補件結案 · CONTRACTOR CLOSE-OUT' : '承包商安全回報 · CONTRACTOR REPORT') + '</div>' +
    '<div style="' + F + 'font-size:24px;line-height:1.3;color:#ffffff;font-weight:900;margin-top:8px">' + esc_(hz.zh) + '</div>' +
    (hz.en ? '<div style="' + F + 'font-size:13px;color:#9fb6cb;margin-top:3px">' + esc_(hz.en) + '</div>' : '') +
    '</td><td valign="top" align="right" width="110">' +
    (closed
      ? '<span style="' + F + 'display:inline-block;background:#e2f2e6;color:#1b6e3c;font-size:12px;font-weight:900;border-radius:999px;padding:6px 12px;white-space:nowrap">✓ 已結案 CLOSED</span>'
      : '<span style="' + F + 'display:inline-block;background:#fff3df;color:#b26a00;font-size:12px;font-weight:900;border-radius:999px;padding:6px 12px;white-space:nowrap">● 開放中 OPEN</span>') +
    '</td></tr></table></td></tr>' +
    '<tr><td height="4" bgcolor="#00B050" style="background:#00B050;font-size:0;line-height:0">&nbsp;</td></tr>' +
    // 基本資料四格
    '<tr><td bgcolor="#f7f9fb" style="background:#f7f9fb;border-bottom:1px solid #e6ebf1">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    meta('承包商', rec.contractor || '—') + meta('填報人', rec.reporter) +
    meta('日期', rec.date) + meta('時間', rec.time, true) +
    '</tr></table></td></tr>' +
    block('巡查發現', 'OBSERVATION', '#c07a18', rec.obsZh, rec.obsEn) +
    block('改善建議', 'RECOMMENDATION', '#1b8a4a', rec.recZh, rec.recEn) +
    pics +
    // 待補欄位
    '<tr><td style="padding:22px 28px 0">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td bgcolor="#fffaf0" style="' + F + 'background:#fffaf0;border:1px dashed #efd29a;border-radius:12px;padding:12px 16px;font-size:13px;line-height:1.6;color:#7a5a1e">' +
    todo + '</td></tr></table></td></tr>' +
    // 按鈕
    '<tr><td style="padding:22px 28px 6px">' + btn(editUrl, '✎　編輯這一筆', true) + '</td></tr>' +
    '<tr><td style="padding:4px 28px 26px">' + btn(dayUrl, '查看 ' + rec.date + ' 全部巡查紀錄 →', false) + '</td></tr>' +
    '</table></td></tr>' +
    // 頁尾
    '<tr><td align="center" style="' + F + 'padding:16px 10px 0;font-size:11px;line-height:1.7;color:#98a2ad">' +
    '此信由 NMDC HSE ' + (opt.wt ? '現場巡查' : '承包商安全回報') + '系統自動寄出，請勿直接回覆。<br>NMDC ENERGY · HSE Walkthrough</td></tr>' +
    '</table></td></tr></table></body></html>';

  var text = subject + '\n\n承包商：' + rec.contractor + '\n填報人：' + rec.reporter +
    '\n日期時間：' + rec.date + ' ' + rec.time + '\n危害種類：' + rec.hazard +
    '\n\n巡查發現：' + rec.obsZh + (rec.obsEn ? '\n' + rec.obsEn : '') +
    '\n\n改善建議：' + rec.recZh + (rec.recEn ? '\n' + rec.recEn : '') +
    '\n\n編輯這一筆：' + editUrl;
  return { subject: subject, html: html, text: text, inline: inline };
}

/**
 * 寄一封測試信預覽版面：拿系統裡最近一筆「有改善前照片」的紀錄當內容。
 * 只能寄給 NOTIFY 名單內的人，且要帶 TEST_KEY。用法：/exec?act=testmail&key=…&to=…
 */
var TEST_KEY = 'nmdc-hse-mailtest';
function testMail_(to) {
  if (notifyTo_().indexOf(to) < 0) throw new Error('收件人不在通知名單內');
  var ss = SpreadsheetApp.openById(SS_ID);
  var read = function (name) {
    var sh = ss.getSheetByName(name), v = sh.getDataRange().getValues(), h = v.shift();
    return v.map(function (r) { var o = {}; h.forEach(function (k, i) { o[k] = r[i]; }); return o; })
      .filter(function (o) { return o.id && String(o.deleted) !== '1'; });
  };
  var all = read('Photos');
  var recs = read('Records');
  var kinds = function (id, k) { return all.filter(function (p) { return p.recordId === id && p.kind === k; }); };
  // 優先挑最近一筆「改善前、改善後都有照片」的紀錄，才看得到兩區照片；沒有就退回只有改善前的
  var rec = null;
  [true, false].forEach(function (needAfter) {
    for (var i = all.length - 1; i >= 0 && !rec; i--) {
      var hit = recs.filter(function (x) { return x.id === all[i].recordId; })[0];
      if (hit && kinds(hit.id, 'before').length && (!needAfter || kinds(hit.id, 'after').length)) rec = hit;
    }
  });
  if (!rec) throw new Error('找不到有照片的紀錄');
  var ph = kinds(rec.id, 'before'), pa = kinds(rec.id, 'after');
  var fmtD = function (v, f) { return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, f) : String(v || ''); };
  var r = {
    id: rec.id, date: fmtD(rec.date, 'yyyy-MM-dd'), time: fmtD(rec.time, 'HH:mm'),
    reporter: rec.reporter || '陳志明', contractor: rec.contractor || '琿宏HH', hazard: rec.hazard || '其他 Other',
    obsZh: rec.obsZh, obsEn: rec.obsEn, recZh: rec.recZh, recEn: rec.recEn
  };
  var blob = function (p) { return DriveApp.getFileById(p.fileId).getBlob(); };
  var blobs = ph.slice(0, MAX_PHOTOS).map(blob), after = pa.slice(0, MAX_PHOTOS).map(blob);
  var cfg = publicCfg_();
  r.days = days_(cfg);
  r.targetDate = addDays_(r.date, r.days);
  if (after.length) { r.status = 'Closed'; r.closeOutDate = fmtD(rec.closeOutDate, 'yyyy-MM-dd') || r.date; }
  var m = buildMail_(r, blobs, after, { test: true });
  MailApp.sendEmail({ to: to, subject: m.subject, htmlBody: m.html, body: m.text, inlineImages: m.inline, name: 'NMDC HSE 承包商回報' });
  return { ok: true, to: to, record: r.id, date: r.date, photos: blobs.length, after: after.length };
}

/* ============================ 逾期通知承包商 ============================ */

/**
 * 主系統每天 08:00 用 ?act=overdue&key=… 叫這裡一次（主系統沒有寄信權限）。
 * 讀主系統 Settings：overdueMail 沒開就什麼都不做；開了就把「未結案且預定完成日已過」的改善單
 * 依承包商分組，每個有填負責人信箱的承包商寄一封彙整信。
 * 同一天只寄一次（記在指令碼屬性），避免重複觸發時連寄。
 * previewTo：只把信寄給這個 NMDC 信箱預覽（不寄承包商、不記錄），測試用。
 */
var OVERDUE_KEY = 'nmdc-hse-overdue-2026';

function readSheet_(ss, name) {
  var sh = ss.getSheetByName(name), v = sh.getDataRange().getValues(), h = v.shift();
  return v.map(function (r) { var o = {}; h.forEach(function (k, i) { o[k] = r[i]; }); return o; })
    .filter(function (o) { return o.id && String(o.deleted) !== '1'; });
}
function ymdOf_(v) {
  return Object.prototype.toString.call(v) === '[object Date]' ? Utilities.formatDate(v, TZ, 'yyyy-MM-dd') : String(v || '').trim();
}
function fullCfg_(ss) {
  var out = {};
  var sh = ss.getSheetByName('Settings'), n = sh.getLastRow();
  if (n > 1) sh.getRange(2, 1, n - 1, 2).getValues().forEach(function (r) {
    if (!r[0]) return;
    try { out[r[0]] = JSON.parse(r[1]); } catch (e) { out[r[0]] = r[1]; }
  });
  return out;
}
/** 通知信收件人：主系統 ⚙ 設定的 notifyTo，沒填或讀不到就用預設的 NOTIFY */
function notifyTo_() {
  try {
    var list = mails_(fullCfg_(SpreadsheetApp.openById(SS_ID)).notifyTo);
    if (list.length) return list;
  } catch (e) { console.error('notifyTo failed: ' + (e && e.message || e)); }
  return NOTIFY;
}
function mails_(s) {
  return String(s || '').split(/[,;，\s]+/).map(function (x) { return x.trim(); })
    .filter(function (x) { return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x); });
}

function overdueRun_(force, previewTo) {
  var ss = SpreadsheetApp.openById(SS_ID);
  var cfg = fullCfg_(ss);
  if (!previewTo && !cfg.overdueMail) return { ok: true, skipped: 'overdueMail off' };
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var props = PropertiesService.getScriptProperties();
  if (!previewTo && !force && props.getProperty('OVERDUE_SENT') === today) return { ok: true, skipped: 'already sent today' };

  var emails = cfg.contractorEmails || {};
  var photos = readSheet_(ss, 'Photos');
  var groups = {};
  readSheet_(ss, 'Records').forEach(function (x) {
    var st = String(x.status || 'Open');
    if (st === 'Closed' || st === 'Pending') return;
    var td = ymdOf_(x.targetDate);
    if (!td || td >= today || !x.contractor) return;
    (groups[x.contractor] = groups[x.contractor] || []).push(x);
  });

  // 預覽時如果目前沒有逾期項目，就拿最近兩筆有照片的紀錄假裝逾期 2 天，好看得到版面
  if (previewTo && !Object.keys(groups).length) {
    var recs = readSheet_(ss, 'Records'), ids = {}, demo = [];
    for (var i = photos.length - 1; i >= 0 && demo.length < 2; i--) {
      var hit = recs.filter(function (x) { return x.id === photos[i].recordId; })[0];
      if (hit && !ids[hit.id]) { ids[hit.id] = 1; demo.push(hit); }
    }
    var p0 = today.split('-');
    var past = Utilities.formatDate(new Date(+p0[0], p0[1] - 1, +p0[2] - 2, 12), TZ, 'yyyy-MM-dd');
    demo.forEach(function (x) { x.targetDate = past; });
    if (demo.length) groups[demo[0].contractor || '琿宏HH'] = demo;
  }

  var sent = [], noMail = [];
  Object.keys(groups).forEach(function (con) {
    var to = mails_(emails[con]);
    if (!previewTo && !to.length) { noMail.push(con); return; }
    var list = groups[con].sort(function (a, b) { return ymdOf_(a.targetDate).localeCompare(ymdOf_(b.targetDate)); });
    var m = buildOverdueMail_(con, list, photos, today, !!previewTo);
    var opt = { subject: m.subject, htmlBody: m.html, body: m.text, inlineImages: m.inline, name: 'NMDC HSE' };
    if (previewTo) opt.to = previewTo;
    else {
      opt.to = to.join(',');
      var cc = mails_(cfg.overdueCc);
      if (cc.length) opt.cc = cc.join(',');
      opt.replyTo = cc.length ? cc[0] : notifyTo_()[0];
    }
    MailApp.sendEmail(opt);
    sent.push({ contractor: con, items: list.length, to: opt.to });
  });
  if (!previewTo) props.setProperty('OVERDUE_SENT', today);
  return { ok: true, today: today, sent: sent, noEmail: noMail };
}

function buildOverdueMail_(con, list, photos, today, preview) {
  var F = "font-family:'Microsoft JhengHei','PingFang TC','Noto Sans TC',Arial,sans-serif;";
  var inline = { logo: Utilities.newBlob(Utilities.base64Decode(LOGO_B64), 'image/png', 'nmdc.png') };
  var dd = function (a, b) {
    var p = a.split('-'), q = b.split('-');
    return Math.round((Date.UTC(+q[0], q[1] - 1, +q[2]) - Date.UTC(+p[0], p[1] - 1, +p[2])) / 86400000);
  };
  var maxOver = 0;
  var items = list.map(function (x, i) {
    var td = ymdOf_(x.targetDate), over = dd(td, today);
    if (over > maxOver) maxOver = over;
    var hz = splitHz_(x.hazard);
    var ph = photos.filter(function (p) { return p.recordId === x.id && p.kind === 'before'; })[0];
    var img = '';
    if (ph && i < 10) {
      try {
        inline['o' + i] = DriveApp.getFileById(ph.fileId).getBlob();
        img = '<td width="120" valign="top" style="padding-left:14px"><img src="cid:o' + i + '" width="120" alt="" ' +
          'style="display:block;width:120px;height:auto;border-radius:10px;border:1px solid #e3e9f0"></td>';
      } catch (e) { }
    }
    return '<tr><td style="padding:0 28px 14px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #f1d4d4;border-radius:14px">' +
      '<tr><td style="padding:14px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td valign="top">' +
      '<div style="' + F + 'font-size:11px;font-weight:800;letter-spacing:.5px;color:#8a97a5">' + esc_(ymdOf_(x.date)) +
      (hz.zh ? '　·　' + esc_(hz.zh) : '') + '</div>' +
      '<div style="' + F + 'font-size:15px;line-height:1.6;color:#1c2732;font-weight:700;margin-top:4px">' + esc_(x.obsZh) + '</div>' +
      (x.obsEn ? '<div style="' + F + 'font-size:12.5px;line-height:1.5;color:#6b7784;margin-top:2px">' + esc_(x.obsEn) + '</div>' : '') +
      '<div style="' + F + 'font-size:13px;line-height:1.55;color:#1b6e3c;margin-top:8px"><b>改善建議</b>　' + esc_(x.recZh) + '</div>' +
      '<div style="margin-top:10px"><span style="' + F + 'display:inline-block;background:#fde3e3;color:#c62828;font-size:12px;font-weight:900;' +
      'border-radius:999px;padding:4px 10px">已逾期 ' + over + ' 天</span>' +
      '<span style="' + F + 'font-size:12px;color:#8a97a5;margin-left:8px">改善期限 ' + esc_(td) + '</span></div>' +
      '</td>' + img + '</tr></table></td></tr></table></td></tr>';
  }).join('');

  var subject = (preview ? '[測試] ' : '') + '[NMDC HSE] 逾期未改善通知｜' + con + '｜' + list.length + ' 項';
  var html =
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>' +
    '<body style="margin:0;padding:0;background:#eef2f6">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef2f6" style="background:#eef2f6"><tr>' +
    '<td align="center" style="padding:28px 12px">' +
    (preview ? '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px"><tr>' +
      '<td bgcolor="#fff3df" style="' + F + 'background:#fff3df;border:1px solid #f1d9a8;border-radius:10px;padding:10px 16px;font-size:13px;color:#7a4b00">' +
      '⚠ 預覽：這是寄給承包商「' + esc_(con) + '」的逾期通知樣式，這封只寄給你，沒有寄給承包商。</td></tr>' +
      '<tr><td height="12" style="font-size:0;line-height:0">&nbsp;</td></tr></table>' : '') +
    '<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px">' +
    '<tr><td style="padding:0 4px 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td><img src="cid:logo" width="96" height="32" alt="NMDC ENERGY" style="display:block;border:0"></td>' +
    '<td align="right" style="' + F + 'font-size:11px;letter-spacing:2px;color:#7d8ea0;font-weight:700">HSE · ' + esc_(SITE) + '</td>' +
    '</tr></table></td></tr>' +
    '<tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e1e7ee;border-radius:18px;overflow:hidden">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
    '<tr><td bgcolor="#7f1d1d" style="background:#7f1d1d;padding:24px 28px 22px;border-radius:18px 18px 0 0">' +
    '<div style="' + F + 'font-size:11px;letter-spacing:2px;color:#fca5a5;font-weight:800">逾期未改善通知 · OVERDUE NOTICE</div>' +
    '<div style="' + F + 'font-size:23px;line-height:1.35;color:#ffffff;font-weight:900;margin-top:8px">' + esc_(con) + '　共 ' + list.length + ' 項逾期</div>' +
    '<div style="' + F + 'font-size:13px;color:#fecaca;margin-top:4px">最久已逾期 ' + maxOver + ' 天，請儘速完成改善並回報。</div>' +
    '</td></tr>' +
    '<tr><td height="4" bgcolor="#c62828" style="background:#c62828;font-size:0;line-height:0">&nbsp;</td></tr>' +
    '<tr><td style="' + F + 'padding:20px 28px 16px;font-size:14px;line-height:1.7;color:#38475a">' +
    '您好，以下為貴公司於 NMDC 通霄工區的 HSE 改善項目，已超過改善期限仍未結案。' +
    '請儘速完成改善，按下方按鈕開啟「待改善清單」，點選該項目上傳改善後照片即可結案；或直接回覆此信告知改善情形。</td></tr>' +
    items +
    '<tr><td style="padding:6px 28px 26px">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>' +
    '<td align="center" bgcolor="#00a24a" style="border-radius:12px;background:#00a24a">' +
    '<a href="' + CONTRACTOR_PAGE + '?tab=todo&co=' + encodeURIComponent(con) + '" style="' + F + 'display:block;padding:15px 18px;font-size:16px;font-weight:800;letter-spacing:.5px;text-decoration:none;color:#ffffff">' +
    '開啟待改善清單・上傳改善後照片 →</a></td></tr></table></td></tr>' +
    '</table></td></tr>' +
    '<tr><td align="center" style="' + F + 'padding:16px 10px 0;font-size:11px;line-height:1.7;color:#98a2ad">' +
    '此信由 NMDC HSE 系統於每天 08:00 自動寄出，項目結案後就不會再收到。<br>NMDC ENERGY · HSE Walkthrough</td></tr>' +
    '</table></td></tr></table></body></html>';

  var text = subject + '\n\n' + list.map(function (x) {
    return '- ' + ymdOf_(x.date) + ' ' + x.obsZh + '（改善期限 ' + ymdOf_(x.targetDate) + '）';
  }).join('\n') + '\n\n承包商安全回報頁：' + CONTRACTOR_PAGE;
  return { subject: subject, html: html, text: text, inline: inline };
}



/* ============================ 每日 16:30 彙整 ============================ */
/*
 * 巡查新增／巡查結案（主系統 ?act=wtnotify）、承包商回報、承包商補件結案，
 * 不再每筆寄一封，而是排進佇列（指令碼屬性 DIGEST_Q），每天 16:30 由觸發器跑 dailyDigest 寄：
 *  - 一封完整彙整給通知名單（notifyTo_）
 *  - 當天有項目的承包商（主系統設定裡有填信箱的），各收一封只含自己項目的彙整
 * 當天沒有新項目就不寄。佇列只在寄成功後才清掉，寄失敗下次會再寄。
 */
var DQ = 'DIGEST_Q';
var DIGEST_TEST_TO = 'paultong.ehs@gmail.com';   // testDigest 預覽信寄到這裡

/** t：n＝新增、x＝結案；src：wt＝主系統巡查、c＝承包商；by：結案的承包商填報人 */
function queue_(t, id, src, by) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var p = PropertiesService.getScriptProperties(), q = [];
    try { q = JSON.parse(p.getProperty(DQ) || '[]'); } catch (e) { q = []; }
    if (!q.some(function (x) { return x.t === t && x.id === id; })) {
      q.push({ t: t, id: id, s: src, b: by || '', at: stamp_(new Date()) });
      p.setProperty(DQ, JSON.stringify(q));
    }
  } finally { lock.releaseLock(); }
}

/** 觸發器每天 16:30 跑這個 */
function dailyDigest() {
  var r = digestRun_({});
  console.log(JSON.stringify(r));
  return r;
}

/**
 * opt.previewTo：只寄給這個信箱預覽（不寄承包商、不清佇列）；佇列空的話拿最近幾筆紀錄示範。
 * opt.asContractor：預覽承包商收到的版本（填承包商名稱，或 '1'＝挑第一家）。
 */
/** NMDC（含「安達希 NMDC」）是業主不是包商 */
function isNmdc_(s) { s = String(s || ''); return !s.trim() || /NMDC/i.test(s) || /安達希/.test(s); }
/** 名稱比對：有中文就比中文字（「金泰TIPL」＝「金泰 TIPL」），沒有就比英數字 */
function conNorm_(s) {
  s = String(s || '');
  var zh = s.replace(/[^㐀-鿿]/g, '');
  return zh || s.toLowerCase().replace(/[^a-z0-9]/g, '');
}
/** 對到主系統設定裡的包商名稱（優先用有填信箱的那份名稱）；對不到就回原名稱 */
function conKey_(name, keys) {
  if (isNmdc_(name)) return '';
  var n = conNorm_(name);
  return keys.filter(function (k) { return conNorm_(k) === n; })[0] || String(name).trim();
}
/** 這筆要寄給哪家包商：承包商欄不是 NMDC 就用它；NMDC 開的單改看權責單位；都是 NMDC 就不寄 */
function conOf_(x, keys) {
  var c = String(x.contractor || '').trim();
  if (!isNmdc_(c)) return conKey_(c, keys);
  var a = String(x.actionBy || '').trim();
  return isNmdc_(a) ? '' : conKey_(a, keys);
}

function digestRun_(opt) {
  opt = opt || {};
  var props = PropertiesService.getScriptProperties();
  var q = [];
  try { q = JSON.parse(props.getProperty(DQ) || '[]'); } catch (e) { q = []; }
  var ss = SpreadsheetApp.openById(SS_ID), cfg = fullCfg_(ss);
  var recs = readSheet_(ss, 'Records'), photos = readSheet_(ss, 'Photos');
  var byId = {};
  recs.forEach(function (x) { byId[x.id] = x; });
  var today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  var emailKeys = Object.keys(cfg.contractorEmails || {});

  var events = q;
  if (opt.previewTo && opt.asContractor && opt.asContractor !== '1') {
    // 預覽某家包商的版本：拿那家最近 4 筆紀錄示範
    var want = conKey_(opt.asContractor, emailKeys);
    if (!want) throw new Error('找不到包商 ' + opt.asContractor + '（NMDC 不寄）');
    events = recs.filter(function (x) { return conOf_(x, emailKeys) === want; }).slice(-4)
      .map(function (x, i) { return { t: i % 2 ? 'x' : 'n', id: x.id, s: x.source === 'contractor' ? 'c' : 'wt', b: '' }; });
    if (!events.length) throw new Error(want + ' 目前沒有任何紀錄可以示範');
    opt.asContractor = want;
  } else if (opt.previewTo && !events.length) {   // 預覽：佇列是空的就拿最近 4 筆示範
    events = recs.slice(-4).map(function (x, i) { return { t: i % 2 ? 'x' : 'n', id: x.id, s: x.source === 'contractor' ? 'c' : 'wt', b: '' }; });
  }
  // 同一筆有「新增」就列在新增（顯示目前狀態，當天結案的也看得到），只有結案的列在結案
  var seen = {}, added = [], closed = [];
  events.forEach(function (e) {
    var rec = byId[e.id];
    if (!rec || seen[e.id + e.t]) return;
    seen[e.id + e.t] = 1;
    var it = { rec: rec, src: e.s, by: e.b };
    if (e.t === 'n') added.push(it);
    else closed.push(it);
  });
  var newIds = {};
  added.forEach(function (it) { newIds[it.rec.id] = 1; });
  closed = closed.filter(function (it) { return !newIds[it.rec.id]; });
  if (!added.length && !closed.length) {
    if (!opt.previewTo && q.length) props.deleteProperty(DQ);   // 佇列裡的紀錄都被刪掉了
    return { ok: true, skipped: 'nothing new' };
  }

  var sent = [];
  var send = function (to, cc, m) {
    var o = { to: to, subject: m.subject, htmlBody: m.html, body: m.text, inlineImages: m.inline, name: 'NMDC HSE 每日彙整' };
    if (cc) o.cc = cc;
    MailApp.sendEmail(o);
    sent.push({ to: to, items: m.n });
  };
  var notify = notifyTo_();
  var cons = {};
  added.concat(closed).forEach(function (it) {
    var c = conOf_(it.rec, emailKeys);   // NMDC 不是包商，不寄；NMDC 開的單看權責單位
    if (c) (cons[c] = cons[c] || { added: [], closed: [] })[added.indexOf(it) >= 0 ? 'added' : 'closed'].push(it);
  });

  if (opt.previewTo) {
    var pc = opt.asContractor === '1' ? Object.keys(cons)[0] : opt.asContractor;
    if (pc && cons[pc]) send(opt.previewTo, '', buildDigest_(cons[pc].added, cons[pc].closed, photos, today, { contractor: pc, preview: true }));
    else send(opt.previewTo, '', buildDigest_(added, closed, photos, today, { preview: true }));
    return { ok: true, preview: true, sent: sent, added: added.length, closed: closed.length };
  }

  // 1) 內部完整彙整
  send(notify.join(','), '', buildDigest_(added, closed, photos, today, {}));
  // 2) 各承包商只收自己的（主系統設定有填信箱才寄；跟通知名單重複的信箱略過）
  var emails = cfg.contractorEmails || {}, lower = notify.map(function (x) { return x.toLowerCase(); }), noMail = [];
  Object.keys(cons).forEach(function (c) {
    var to = mails_(emails[c]).filter(function (x) { return lower.indexOf(x.toLowerCase()) < 0; });
    if (!to.length) { noMail.push(c); return; }
    try { send(to.join(','), '', buildDigest_(cons[c].added, cons[c].closed, photos, today, { contractor: c })); }
    catch (e) { console.error('contractor digest failed ' + c + ': ' + (e && e.message || e)); }
  });

  // 寄成功才把這次處理過的清掉；寄信期間新排進來的保留到下一次
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var now = [];
    try { now = JSON.parse(props.getProperty(DQ) || '[]'); } catch (e) { now = []; }
    var done = {};
    q.forEach(function (x) { done[x.t + x.id] = 1; });
    now = now.filter(function (x) { return !done[x.t + x.id]; });
    if (now.length) props.setProperty(DQ, JSON.stringify(now)); else props.deleteProperty(DQ);
    props.setProperty('DIGEST_LAST', stamp_(new Date()) + '｜新增 ' + added.length + '・結案 ' + closed.length);
  } finally { lock.releaseLock(); }
  return { ok: true, added: added.length, closed: closed.length, sent: sent, noEmail: noMail };
}

/** 縮圖：用 Drive 產生的小圖，整封信不會太大；拿不到就不放 */
function thumb_(fileId) {
  try { var t = DriveApp.getFileById(fileId).getThumbnail(); return t && t.getBytes().length ? t : null; } catch (e) { return null; }
}

/** opt.contractor：承包商版（只有自己的項目、按鈕開待改善清單、不放內部欄位）；opt.preview：測試標示 */
function buildDigest_(added, closed, photos, today, opt) {
  var F = "font-family:'Microsoft JhengHei','PingFang TC','Noto Sans TC',Arial,sans-serif;";
  var inline = { logo: Utilities.newBlob(Utilities.base64Decode(LOGO_B64), 'image/png', 'nmdc.png') };
  var con = opt.contractor || '', k = 0;
  var pic = function (recId, kind, label) {
    var ph = photos.filter(function (p) { return p.recordId === recId && p.kind === kind; })[0];
    var b = ph && thumb_(ph.fileId);
    if (!b) return '';
    var key = 'i' + (k++);
    inline[key] = b;
    return '<td width="112" valign="top" style="padding-left:10px">' +
      '<div style="' + F + 'font-size:10px;font-weight:800;letter-spacing:.5px;color:' + (kind === 'after' ? '#1b8a4a' : '#8a97a5') + ';margin-bottom:3px">' + label + '</div>' +
      '<img src="cid:' + key + '" width="112" alt="' + label + '" style="display:block;width:112px;height:auto;border-radius:8px;border:1px solid #e3e9f0"></td>';
  };
  var card = function (it, isClose) {
    var x = it.rec, hz = splitHz_(x.hazard), st = String(x.status || 'Open'), done = st === 'Closed';
    if (!hz.zh) hz = { zh: String(x.obsZh || '').slice(0, 30), en: '' };
    var src = it.src === 'c' ? '承包商回報' : '現場巡查';
    var date = ymdOf_(x.date), time = hmOf_(x.time), td = ymdOf_(x.targetDate), co = ymdOf_(x.closeOutDate);
    var pill = done
      ? '<span style="' + F + 'display:inline-block;background:#e2f2e6;color:#1b6e3c;font-size:11.5px;font-weight:900;border-radius:999px;padding:3px 10px">✓ 已結案' + (co ? ' ' + esc_(co) : '') + '</span>'
      : '<span style="' + F + 'display:inline-block;background:#fff3df;color:#b26a00;font-size:11.5px;font-weight:900;border-radius:999px;padding:3px 10px">● 開放中　改善期限 ' + esc_(td || '—') + '</span>';
    var extra = !con && (x.actionBy || x.risk) ? '<div style="' + F + 'font-size:12px;color:#6b7784;margin-top:6px">' +
      [x.actionBy && '權責單位 ' + esc_(x.actionBy), x.risk && '風險等級 ' + esc_(x.risk)].filter(String).join(' · ') + '</div>' : '';
    var link = con ? '' : '<div style="margin-top:8px"><a href="' + MAIN_URL + '&d=' + date + '&e=' + encodeURIComponent(x.id) + '" style="' + F + 'font-size:12.5px;font-weight:800;color:#00a24a;text-decoration:none">✎ 開啟這一筆 →</a></div>';
    return '<tr><td style="padding:0 24px 12px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid ' + (done ? '#cfe8d7' : '#e1e7ee') + ';border-radius:14px">' +
      '<tr><td style="padding:14px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td valign="top">' +
      '<div style="' + F + 'font-size:11px;font-weight:800;letter-spacing:.3px;color:#8a97a5">' + src + '　·　' + esc_(date) + ' ' + esc_(time) +
      (con ? '' : '　·　' + esc_(x.contractor || 'NMDC')) + '　·　' + esc_(x.reporter || '') + '</div>' +
      '<div style="' + F + 'font-size:15px;line-height:1.4;color:#002038;font-weight:900;margin-top:5px">' + esc_(hz.zh) +
      (hz.en ? ' <span style="font-size:12px;color:#8a97a5;font-weight:600">' + esc_(hz.en) + '</span>' : '') + '</div>' +
      '<div style="' + F + 'font-size:14px;line-height:1.6;color:#1c2732;font-weight:600;margin-top:4px">' + esc_(x.obsZh) + '</div>' +
      (x.obsEn ? '<div style="' + F + 'font-size:12.5px;line-height:1.5;color:#6b7784;margin-top:2px">' + esc_(x.obsEn) + '</div>' : '') +
      (x.recZh ? '<div style="' + F + 'font-size:13px;line-height:1.55;color:#1b6e3c;margin-top:6px"><b>改善建議</b>　' + esc_(x.recZh) + '</div>' : '') +
      '<div style="margin-top:8px">' + pill + (isClose && it.by ? '<span style="' + F + 'font-size:12px;color:#6b7784;margin-left:8px">承包商 ' + esc_(it.by) + ' 補件結案</span>' : '') + '</div>' +
      extra + link +
      '</td>' + pic(x.id, 'before', '改善前') + pic(x.id, 'after', '改善後') + '</tr></table></td></tr></table></td></tr>';
  };
  var sec = function (title, en, color, list, isClose) {
    if (!list.length) return '';
    return '<tr><td style="padding:20px 24px 10px"><div style="' + F + 'font-size:12px;letter-spacing:1.5px;font-weight:900;color:' + color + '">' +
      title + ' ' + list.length + ' 項　<span style="color:#9aa6b2">' + en + '</span></div></td></tr>' +
      list.map(function (it) { return card(it, isClose); }).join('');
  };
  var n = added.length + closed.length;
  var subject = (opt.preview ? '[測試] ' : '') + (con ? '[NMDC HSE 每日彙整] ' + con + '｜' : '[HSE 每日彙整] ') + today +
    '｜新增 ' + added.length + '・結案 ' + closed.length;
  var btnUrl = con ? CONTRACTOR_PAGE + '?tab=todo&co=' + encodeURIComponent(con) : MAIN_URL + '&d=' + today;
  var btnTxt = con ? '開啟待改善清單・上傳改善後照片 →' : '開啟巡查系統 →';
  var html =
    '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>' +
    '<body style="margin:0;padding:0;background:#eef2f6">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef2f6" style="background:#eef2f6"><tr>' +
    '<td align="center" style="padding:28px 12px">' +
    (opt.preview ? '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px"><tr>' +
      '<td bgcolor="#fff3df" style="' + F + 'background:#fff3df;border:1px solid #f1d9a8;border-radius:10px;padding:10px 16px;font-size:13px;color:#7a4b00">' +
      '⚠ 測試信：預覽每日 16:30 彙整' + (con ? '（承包商「' + esc_(con) + '」收到的版本）' : '') + '，只寄給你。</td></tr>' +
      '<tr><td height="12" style="font-size:0;line-height:0">&nbsp;</td></tr></table>' : '') +
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="width:100%;max-width:640px">' +
    '<tr><td style="padding:0 4px 14px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>' +
    '<td><img src="cid:logo" width="96" height="32" alt="NMDC ENERGY" style="display:block;border:0"></td>' +
    '<td align="right" style="' + F + 'font-size:11px;letter-spacing:2px;color:#7d8ea0;font-weight:700">HSE · ' + esc_(SITE) + '</td>' +
    '</tr></table></td></tr>' +
    '<tr><td bgcolor="#ffffff" style="background:#ffffff;border:1px solid #e1e7ee;border-radius:18px;overflow:hidden">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0">' +
    '<tr><td bgcolor="#002038" style="background:#002038;padding:22px 24px 20px;border-radius:18px 18px 0 0">' +
    '<div style="' + F + 'font-size:11px;letter-spacing:2px;color:#4fd18b;font-weight:800">每日彙整 · DAILY SUMMARY</div>' +
    '<div style="' + F + 'font-size:22px;line-height:1.35;color:#ffffff;font-weight:900;margin-top:6px">' + (con ? esc_(con) + '　' : '') + esc_(today) + ' HSE 巡查／承包商回報</div>' +
    '<div style="' + F + 'font-size:13px;color:#9fb6cb;margin-top:4px">新增 ' + added.length + ' 項　·　結案 ' + closed.length + ' 項（前一次彙整之後到 16:30）</div>' +
    '</td></tr>' +
    '<tr><td height="4" bgcolor="#00B050" style="background:#00B050;font-size:0;line-height:0">&nbsp;</td></tr>' +
    (con ? '<tr><td style="' + F + 'padding:18px 24px 0;font-size:14px;line-height:1.7;color:#38475a">您好，以下為貴公司今天在 NMDC 通霄工區的 HSE 項目。' +
      '開放中的項目請於改善期限前完成，按下方按鈕上傳改善後照片即可結案。</td></tr>' : '') +
    sec('新增', 'NEW', '#c07a18', added, false) +
    sec('結案', 'CLOSED', '#1b8a4a', closed, true) +
    '<tr><td style="padding:10px 24px 24px">' +
    '<table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>' +
    '<td align="center" bgcolor="#00a24a" style="border-radius:12px;background:#00a24a">' +
    '<a href="' + btnUrl + '" style="' + F + 'display:block;padding:14px 18px;font-size:15px;font-weight:800;letter-spacing:.5px;text-decoration:none;color:#ffffff">' + btnTxt + '</a></td></tr></table></td></tr>' +
    '</table></td></tr>' +
    '<tr><td align="center" style="' + F + 'padding:16px 10px 0;font-size:11px;line-height:1.7;color:#98a2ad">' +
    '此信由 NMDC HSE 系統每天 16:30 自動彙整寄出，當天沒有新項目就不寄。<br>NMDC ENERGY · HSE Walkthrough</td></tr>' +
    '</table></td></tr></table></body></html>';
  var line = function (it) { var x = it.rec; return '- ' + ymdOf_(x.date) + ' ' + (con ? '' : (x.contractor || 'NMDC') + ' ') + String(x.obsZh || '') + '（' + (String(x.status) === 'Closed' ? '已結案' : '改善期限 ' + ymdOf_(x.targetDate)) + '）'; };
  var text = subject + '\n\n新增：\n' + (added.map(line).join('\n') || '（無）') + '\n\n結案：\n' + (closed.map(line).join('\n') || '（無）') + '\n\n' + btnUrl;
  return { subject: subject, html: html, text: text, inline: inline, n: n };
}

/** 在編輯器執行一次：授權並建立每天 16:30 的觸發器（重複執行不會重複建立）。 */
function setupDigest() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'dailyDigest') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('dailyDigest').timeBased().everyDays(1).atHour(16).nearMinute(30).inTimezone(TZ).create();
  Logger.log('已建立每天 16:30 彙整觸發器；寄信額度剩 ' + MailApp.getRemainingDailyQuota() + '；目前佇列 ' +
    (JSON.parse(PropertiesService.getScriptProperties().getProperty(DQ) || '[]').length) + ' 筆');
}

/** 在編輯器執行：寄一封彙整預覽給自己（不清佇列、不寄承包商） */
function testDigest() {
  var me = DIGEST_TEST_TO;
  Logger.log(JSON.stringify(digestRun_({ previewTo: me })));
  Logger.log(JSON.stringify(digestRun_({ previewTo: me, asContractor: '1' })));
}
