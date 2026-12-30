// ===== Environmental E-System — Code.gs v5 (split storage + device stats + visitor log) =====
// Google Sheet ID: 12GwWG_gqqb0A-a8GN5yfUEyRIfrZqDA7VGz1GoiBup0
// 資料表名稱: Data
// 每類資料存在不同儲存格，更穩定可擴展
//
// v4 變更：
//   - 新增 ?action=deviceStats（設備分布統計）
//   - ?action=incVisits 會同時記錄 os / browser / form 三個參數到「DeviceStats」工作表
//   - incVisits / incLinkClick 的 Lock 改成 try/finally，避免例外時鎖沒釋放
//
// v5 變更：
//   - ?action=incVisits 多接收 vid（瀏覽器訪客代號）與 ip（前端用 ipify 查到的公網 IP）
//     寫入「Visitors」工作表，每個訪客代號一列（id / ip / os / browser / form / count / firstSeen / lastSeen）
//   - 新增 ?action=visitorList（回傳訪客清單，前端只在編輯者登入後才會呼叫）

var SHEET_ID   = '12GwWG_gqqb0A-a8GN5yfUEyRIfrZqDA7VGz1GoiBup0';
var SHEET_NAME = 'Data';
var NCR_SHEET_ID = '1t_3RwuZS8--9JA_HUKEBTLV7hFih5WvxLb5B2WXhvDE';
var NCR_SYNC_SHEET = 'SyncData';

// 設備統計工作表名稱（與 Data 同一份試算表，第一次呼叫會自動建立）
var DEVICE_SHEET_NAME = 'DeviceStats';

// 訪客清單工作表名稱（與 Data 同一份試算表，第一次呼叫會自動建立）
var VISITOR_SHEET_NAME = 'Visitors';
// 訪客清單最多回傳幾筆（依最後造訪時間排序）
var VISITOR_LIST_LIMIT = 300;

// 排班工具通行碼（選填；留空 = 不驗證）
var ROSTER_TOKEN = '';

// 資料儲存格對應表（key = JS 變數名稱，必須與前端一致）
var STORAGE = {
  parts:             'A1',
  tasks:             'A2',
  bulletins:         'A3',
  archivedBulletins: 'A4',
  documents:         'A5',
  sections:          'A6',
  scheduleData:      'A7',
  events:            'A8',
  otRecords:         'A9',
  leaveRecords:      'A10',
  schedule:          'A11',
  schMonths:         'A12',
  hiddenTabs:        'A13',
  docNotes:          'A14',
  docLastUpdated:    'A15',
  rosterData:        'A16',
  eventTypes:        'A17',
  vessels:           'A18',
  envScopes:         'A19',
  archivedScopes:    'A20',
  envScopeSeeded:    'A21',
  contacts:          'A22',
  lineNotify:        'A23',   // LINE 提醒設定（LINE 機器人的 GAS 只讀這格）
  lineMemos:         'A24',   // LINE 每日提醒的「今日其他提醒事項」[{id,date,text,by,at}]（網頁與 LINE /提醒 都能加）
  permits:           'A25',   // 環保許可 [{id,name,authority,versions:[...]}]（讀寫依這張表的順序對應 A1、A2…，新欄位一定要加在最後）
};
var LAST_SYNC_CELL = 'B1';
var VISITS_CELL = 'B2';
var DAILY_VISITS_CELL = 'B3'; // JSON: {"2026-08-05":12,"2026-08-06":18,...}
var LINE_INBOX_CELL = 'B9';   // JSON 陣列：LINE 機器人新增／完成的待合併項目（見 applyLineInbox_）
var LINE_PREVIEW_CELL = 'B10'; // JSON：LINE 機器人寫入的卡片預覽 {daily, weekly, at}（Flex bubble）
var LINE_QUOTA_CELL = 'B8';   // JSON：LINE 機器人寫入的推播額度 {limit, used, remaining, perPush, checkedAt...}
var LINK_CLICKS_CELL = 'B4';  // JSON: {"linkId_or_url": {name:"...", count:12, lastClick:"..."}}

// ── 人員 Email 對照表 ──
var EMAILS = {
  'Paul':       'paul.tong@nmdc-group.com',
  'Raymond':    'Raymond.huang@nmdc-group.com',
  'Sean':       'Sean.chu@nmdc-group.com',
  'Jacqueline': 'Jacqueline.Peng@nmdc-group.com'
};

// ─────────────────────────────────────────
// Sheet helper
// ─────────────────────────────────────────
function getSheet() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sheet = ss.getSheetByName(SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAME);
  return sheet;
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ─────────────────────────────────────────
// 讀取所有資料（從多個儲存格組合成一個物件）
// ─────────────────────────────────────────
function getAllData() {
  var sheet = getSheet();
  var keys = Object.keys(STORAGE);
  // 欄位數以 STORAGE 為準，之後新增欄位不用再改範圍
  var range = sheet.getRange(1, 1, keys.length, 1).getValues();
  var data = {};

  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var raw = range[i][0];
    if (!raw) {
      // 預設值
      data[key] = (key === 'docNotes' || key === 'docLastUpdated' || key === 'envScopeSeeded') ? ''
                  : (key === 'scheduleData' || key === 'otRecords' || key === 'leaveRecords' || key === 'rosterData' || key === 'lineNotify') ? {}
                  : [];
      continue;
    }
    if (typeof raw === 'string') {
      try { data[key] = JSON.parse(raw); }
      catch(e) {
        data[key] = (key === 'docNotes' || key === 'docLastUpdated') ? String(raw) : null;
      }
    } else {
      data[key] = raw; // 數字或其他直接值
    }
  }
  // LINE 新增、還沒被網頁存檔吃進去的也一起顯示；_lineOps 記下這個分頁「看過」哪些，存檔時會原樣帶回來
  var ops = readLineInbox_(sheet);
  applyLineInbox_(data, ops);
  data._lineOps = ops.map(function(o) { return o.opId; });
  return data;
}

// ─────────────────────────────────────────
// LINE 收件匣（B9）：LINE 機器人新增活動／待辦、標記完成時寫在這裡，不直接改 A2/A8。
// 網頁每次編輯都會整包存檔，開著的舊分頁會用舊資料蓋掉 LINE 剛加的，所以：
//   - 讀取：全部合併顯示，並把 opId 放進 data._lineOps
//   - 存檔：分頁「沒看過」的項目合併進去（舊分頁存幾次都會補回來）；
//           分頁「看過」的項目以分頁為準（使用者可能刪掉了），寫完從收件匣移除
// 每筆：{opId, op:'addEvent'|'addTask'|'doneTask'|'addMemo'|'delMemo', item?, id?, doneAt?, at}
// ─────────────────────────────────────────
function readLineInbox_(sheet) {
  try {
    var raw = sheet.getRange(LINE_INBOX_CELL).getValue();
    var v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v : [];
  } catch (e) { return []; }
}

function applyLineInbox_(data, ops) {
  if (!ops.length) return;
  if (!Array.isArray(data.events)) data.events = [];
  if (!Array.isArray(data.tasks)) data.tasks = [];
  if (!Array.isArray(data.lineMemos)) data.lineMemos = [];
  var has = function(list, id) { return list.some(function(x) { return x && x.id === id; }); };
  ops.forEach(function(o) {
    if (o.op === 'addEvent' && o.item && !has(data.events, o.item.id)) data.events.unshift(o.item);
    if (o.op === 'addTask' && o.item && !has(data.tasks, o.item.id)) data.tasks.push(o.item);
    if (o.op === 'doneTask') {
      data.tasks.forEach(function(t) { if (t && t.id === o.id && !t.done) { t.done = true; t.doneAt = o.doneAt; } });
    }
    if (o.op === 'addMemo' && o.item && !has(data.lineMemos, o.item.id)) data.lineMemos.push(o.item);
    if (o.op === 'delMemo') data.lineMemos = data.lineMemos.filter(function(m) { return !m || m.id !== o.id; });
  });
}

/** 存檔寫入後，把分頁已經看過的項目從收件匣移除（重讀一次，保留寫入期間 LINE 新加的） */
function clearLineInbox_(sheet, seenIds) {
  if (!seenIds.length) return;
  var seen = {};
  seenIds.forEach(function(id) { seen[id] = 1; });
  var all = readLineInbox_(sheet);
  var left = all.filter(function(o) { return !seen[o.opId]; });
  if (left.length !== all.length) sheet.getRange(LINE_INBOX_CELL).setValue(left.length ? JSON.stringify(left) : '');
}

// ─────────────────────────────────────────
// 儲存所有資料（拆開存到不同儲存格）
// ─────────────────────────────────────────
function saveAllData(payload) {
  var sheet = getSheet();
  var keys = Object.keys(STORAGE);
  var updates = [];

  // 安全閥：payload 裡連一個資料欄位都沒有 → 一定不是前端的正常存檔，拒絕寫入以免整包清空
  var present = keys.filter(function(k){ return payload && payload[k] !== undefined; });
  if (!present.length) throw new Error('saveAllData 拒絕寫入：請求內沒有任何資料欄位（' + keys.join('/') + '）');
  // 主要清單（tasks / bulletins / documents / sections）若全部同時為空，也拒絕（正常使用不會一次全清）
  var core = ['tasks','bulletins','documents','sections'];
  var allCoreEmpty = core.every(function(k){ var v = payload[k]; return v === undefined || v === null || (Array.isArray(v) && v.length === 0); });
  if (allCoreEmpty) throw new Error('saveAllData 拒絕寫入：tasks／bulletins／documents／sections 全部為空，疑似誤送空資料');

  // 改版前就開著的分頁沒有 lineMemos 這個欄位，存檔時保留雲端原本的，不要清空
  if (payload.lineMemos === undefined) {
    try { var lm = sheet.getRange(STORAGE.lineMemos).getValue(); payload.lineMemos = lm ? JSON.parse(lm) : []; } catch (e) { payload.lineMemos = []; }
  }
  // 改版前就開著的分頁沒有 permits，同樣保留雲端原本的
  if (payload.permits === undefined) {
    try { var pm = sheet.getRange(STORAGE.permits).getValue(); payload.permits = pm ? JSON.parse(pm) : []; } catch (e) { payload.permits = []; }
  }
  var seenOps = Array.isArray(payload._lineOps) ? payload._lineOps : [];
  applyLineInbox_(payload, readLineInbox_(sheet).filter(function(o) { return seenOps.indexOf(o.opId) < 0; }));

  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var val = payload[key];
    var serialized;
    if (val === undefined || val === null) {
      serialized = '';
    } else if (typeof val === 'string') {
      serialized = val;
    } else {
      serialized = JSON.stringify(val);
    }
    // Google Sheet 單格上限 50,000 字：超過會讓整批 setValues 失敗，所有資料都存不進去
    if (serialized.length > 50000) {
      throw new Error('資料「' + key + '」共 ' + serialized.length + ' 字，超過 Google Sheet 單格 50,000 字上限（公告內若有 base64 圖片請改用圖片上傳按鈕）');
    }
    updates.push([serialized]);
  }

  // 批次寫入 A1:A<欄位數>
  sheet.getRange(1, 1, updates.length, 1).setValues(updates);
  clearLineInbox_(sheet, seenOps);
  sheet.getRange(LAST_SYNC_CELL).setValue(new Date().toLocaleString('zh-TW'));
  return { ok: true, savedKeys: keys.length };
}

// ─────────────────────────────────────────
// GET — 回傳整個 data 物件
// ─────────────────────────────────────────
// Bulletin 圖片資料夾 (第一次執行會自動建立)
var BULLETIN_IMG_FOLDER_ID = '';
var VESSEL_ATTACH_ROOT_ID = '1oFllo_zNxw3cMQU2C78kLcsZncHhLcLu';

// 一次性授權：執行這個函式來授權 Drive 存取權限
function authorizeDrive() {
  var root = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID);
  Logger.log('✅ Drive 授權成功！資料夾: ' + root.getName());
}

// 公告圖片資料夾：
//   1) 若有填 BULLETIN_IMG_FOLDER_ID → 直接用該資料夾
//   2) 否則在船舶附件根目錄 (VESSEL_ATTACH_ROOT_ID) 底下自動建立/使用「EHS-Bulletin-Images」子資料夾
//   3) 上述都失敗 → 在我的雲端硬碟根目錄建立「EHS-Bulletin-Images」
function getOrCreateBulFolder() {
  if (BULLETIN_IMG_FOLDER_ID) {
    try { return DriveApp.getFolderById(BULLETIN_IMG_FOLDER_ID); } catch(e){}
  }
  var parent = null;
  try { parent = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID); } catch(e){ parent = null; }
  if (parent) {
    var subs = parent.getFoldersByName('EHS-Bulletin-Images');
    if (subs.hasNext()) return subs.next();
    return parent.createFolder('EHS-Bulletin-Images');
  }
  var folders = DriveApp.getFoldersByName('EHS-Bulletin-Images');
  if (folders.hasNext()) return folders.next();
  return DriveApp.createFolder('EHS-Bulletin-Images');
}

// 公告圖片給 <img src> 用的網址（drive.google.com/uc?export=view 已常常無法直接顯示，改用 thumbnail 端點）
function bulImageUrl_(fileId) {
  return 'https://drive.google.com/thumbnail?id=' + fileId + '&sz=w1600';
}

function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || null;

  // action=lineQuota → LINE 機器人每小時寫進 B8 的推播額度、B10 的卡片預覽（網頁「💬 LINE」視窗顯示用，只讀）
  if (action === 'lineQuota') {
    try {
      var sh = getSheet();
      var raw = sh.getRange(LINE_QUOTA_CELL).getValue();
      var pv = sh.getRange(LINE_PREVIEW_CELL).getValue();
      return jsonOut_({ ok: true, quota: raw ? JSON.parse(raw) : null, preview: pv ? JSON.parse(pv) : null });
    } catch (err) {
      return jsonOut_({ ok: false, error: err.message });
    }
  }

  // action=findVesselFile → 根據子資料夾+檔名查 URL
  if (action === 'findVesselFile') {
    try {
      var folderName = e.parameter.folder;
      var fileName = e.parameter.name;
      if (!folderName || !fileName) throw new Error('Missing folder or name');
      var root = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID);
      var subs = root.getFoldersByName(folderName);
      if (!subs.hasNext()) throw new Error('子資料夾不存在');
      var sub = subs.next();
      var files = sub.getFilesByName(fileName);
      if (!files.hasNext()) throw new Error('檔案還在上傳中');
      var file = files.next();
      var url = 'https://drive.google.com/file/d/' + file.getId() + '/view';
      return jsonOut_({ok:true, url:url, id:file.getId()});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=findImage / findBulImage → 根據檔名查公告圖片 URL（前端 no-cors 上傳後用這個查回網址）
  if (action === 'findImage' || action === 'findBulImage') {
    try {
      var name = e.parameter.name;
      if (!name) throw new Error('No filename');
      var folder = getOrCreateBulFolder();
      var files = folder.getFilesByName(name);
      if (!files.hasNext()) throw new Error('圖片還在上傳中');
      var file = files.next();
      try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch(e2){}
      return jsonOut_({ok:true, url:bulImageUrl_(file.getId()), id:file.getId()});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=lastImage → 回傳資料夾最新一張圖片的 URL
  if (action === 'lastImage') {
    try {
      var folder = getOrCreateBulFolder();
      var files = folder.getFiles();
      var latest = null;
      while (files.hasNext()) {
        var f = files.next();
        if (!latest || f.getDateCreated() > latest.getDateCreated()) latest = f;
      }
      if (!latest) throw new Error('No image found');
      var url = bulImageUrl_(latest.getId());
      return jsonOut_({ok:true, url:url, id:latest.getId()});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=expiring → 從改善單 Sheet 讀取即將到期資料
  if (action === 'expiring') {
    try {
      var days = parseInt(e.parameter.days || '7', 10);
      var result = getNcrExpiring(days);
      return jsonOut_(result);
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=visits → 讀取瀏覽人次
  if (action === 'visits') {
    try {
      var sheet = getSheet();
      var v = sheet.getRange(VISITS_CELL).getValue() || 0;
      return jsonOut_({ok:true, visits: Number(v)});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=incVisits → 增加一次瀏覽人次並回傳新值 + 每日統計 + 設備統計
  // 前端會帶 &os=Windows&browser=Chrome&form=電腦 三個參數
  if (action === 'incVisits') {
    try {
      var sheet = getSheet();
      var next = 0;
      var lock = LockService.getScriptLock();
      lock.tryLock(3000);
      try {
        // 總次數 +1
        var cur = Number(sheet.getRange(VISITS_CELL).getValue() || 0);
        next = cur + 1;
        sheet.getRange(VISITS_CELL).setValue(next);
        // 每日統計
        var dailyRaw = sheet.getRange(DAILY_VISITS_CELL).getValue();
        var daily = {};
        if (dailyRaw) { try { daily = JSON.parse(dailyRaw); } catch(e2) {} }
        var today = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
        daily[today] = (daily[today] || 0) + 1;
        // 只保留最近 90 天
        var keys = Object.keys(daily).sort();
        if (keys.length > 90) {
          for (var i = 0; i < keys.length - 90; i++) delete daily[keys[i]];
        }
        sheet.getRange(DAILY_VISITS_CELL).setValue(JSON.stringify(daily));
      } finally {
        try { lock.releaseLock(); } catch(e3) {}
      }
      // 設備統計（獨立上鎖；失敗不影響人次計數的回傳）
      try { recordDevice_(e.parameter); } catch(e4) { Logger.log('recordDevice_ error: ' + e4.message); }
      // 訪客清單（獨立上鎖；失敗不影響人次計數的回傳）
      try { recordVisitor_(e.parameter); } catch(e5) { Logger.log('recordVisitor_ error: ' + e5.message); }
      return jsonOut_({ok:true, visits: next});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=dailyVisits → 回傳每日統計 JSON
  if (action === 'dailyVisits') {
    try {
      var sheet = getSheet();
      var raw = sheet.getRange(DAILY_VISITS_CELL).getValue();
      var daily = {};
      if (raw) { try { daily = JSON.parse(raw); } catch(e) {} }
      return jsonOut_({ok:true, daily: daily});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=deviceStats → 回傳設備分布 { ok, since, devices:{form, os, browser, combo} }
  if (action === 'deviceStats') {
    try {
      return jsonOut_(getDeviceStats_());
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=visitorList → 回傳訪客清單 { ok, total, visitors:[{id, ip, os, browser, form, count, firstSeen, lastSeen}] }
  if (action === 'visitorList') {
    try {
      return jsonOut_(getVisitorList_());
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=incLinkClick → 記錄外部連結點擊 (params: id, name, url)
  if (action === 'incLinkClick') {
    try {
      var sheet = getSheet();
      var count = 0;
      var lock = LockService.getScriptLock();
      lock.tryLock(3000);
      try {
        var raw = sheet.getRange(LINK_CLICKS_CELL).getValue();
        var clicks = {};
        if (raw) { try { clicks = JSON.parse(raw); } catch(e) {} }
        var linkId = e.parameter.id || e.parameter.url || 'unknown';
        var linkName = e.parameter.name || linkId;
        var linkUrl = e.parameter.url || '';
        if (!clicks[linkId]) clicks[linkId] = { name: linkName, url: linkUrl, count: 0, firstClick: '' };
        clicks[linkId].count = (clicks[linkId].count || 0) + 1;
        clicks[linkId].name = linkName;
        clicks[linkId].url = linkUrl;
        clicks[linkId].lastClick = new Date().toISOString();
        if (!clicks[linkId].firstClick) clicks[linkId].firstClick = clicks[linkId].lastClick;
        sheet.getRange(LINK_CLICKS_CELL).setValue(JSON.stringify(clicks));
        count = clicks[linkId].count;
      } finally {
        try { lock.releaseLock(); } catch(e3) {}
      }
      return jsonOut_({ok:true, count: count});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // action=linkClicks → 回傳所有外部連結點擊統計
  if (action === 'linkClicks') {
    try {
      var sheet = getSheet();
      var raw = sheet.getRange(LINK_CLICKS_CELL).getValue();
      var clicks = {};
      if (raw) { try { clicks = JSON.parse(raw); } catch(e) {} }
      return jsonOut_({ok:true, clicks: clicks});
    } catch(err) {
      return jsonOut_({ok:false, error:err.message});
    }
  }

  // ── 📧 環保部門週報 ENV WEEKLY REPORT ──
  if (action === 'mailConfig') {
    try { return jsonOut_({ok:true, config: getMailConfig_()}); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'saveMailConfig') {   // 小設定也可用 GET（前端主要用 POST）
    try { return jsonOut_({ok:true, config: saveMailConfig_(JSON.parse(e.parameter.cfg || '{}'))}); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'trackerMailPreview') {
    try {
      var pv = buildTrackerMail_({ noBlobs: true });
      var cfgNow = getMailConfig_();
      // 預覽用：cid 圖片換成 Drive 網址
      var htmlPv = pv.html.replace(/src="cid:logo"/g, 'src="' + nmdcLogoDataUrl_() + '"').replace(/src="cid:kpi"/g, 'src="' + ((cfgNow.kpi && cfgNow.kpi.url) || 'https://drive.google.com/thumbnail?id=') + '"');
      (pv.photoList || []).forEach(function(p, i) { htmlPv = htmlPv.replace('src="cid:photo' + (i - (i % 2)) + (i % 2) + '"', 'src="' + (p.url || '') + '"'); });
      (pv.specialList || []).forEach(function(x, i) { x.photos.forEach(function(p, n) { htmlPv = htmlPv.replace('src="cid:sev' + i + '_' + n + '"', 'src="' + (p.url || '') + '"'); }); });
      return jsonOut_({ok:true, subject: pv.subject, html: htmlPv, total: pv.total, overdue: pv.overdue, ncr: pv.ncr, photos: pv.photos, kpi: pv.kpi, range: pv.range});
    } catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'sendTrackerNow') {
    try { return jsonOut_(sendTrackerMail_(e.parameter.to || '', 'manual')); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  // 設定頁「測試失敗通知」：寄一封樣本警示信，確認失敗時真的收得到
  if (action === 'testAlert') {
    try {
      _trkAlerted = false;
      alertSendFailure_('測試通知（不是真的失敗）', '這是一封測試信，用來確認「週報寄送失敗」時通知信收得到。系統目前正常。',
                        '由「📧 週報設定 → ⚠ 測試失敗通知」按鈕觸發');
      return jsonOut_({ok:true, to: TRK_ALERT_TO});
    } catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'authInfo') {         // 診斷用：看後端目前是用哪個帳號執行、授權是否完整
    try {
      var ai = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL);
      var gmailOk = true, gmailErr = '';
      try { GmailApp.search('subject:__probe__', 0, 1); } catch (ge) { gmailOk = false; gmailErr = ge.message; }
      return jsonOut_({ ok: true,
        effectiveUser: Session.getEffectiveUser().getEmail(),
        status: String(ai.getAuthorizationStatus()),
        authUrl: ai.getAuthorizationStatus() === ScriptApp.AuthorizationStatus.REQUIRED ? ai.getAuthorizationUrl() : '',
        gmailOk: gmailOk, gmailError: gmailErr });
    } catch (err) { return jsonOut_({ ok: false, error: err.message }); }
  }
  if (action === 'mailLog') {          // 寄送紀錄（最近 N 筆，含退信檢查）
    try { return jsonOut_(listMailLog_(parseInt(e.parameter.limit, 10) || 30)); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'sendReminderNow') {
    try { return jsonOut_(sendReminderMail_(true)); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'makeKpiSlide') {   // 設定頁預覽用：存到 B7，不影響附件用的 B6
    try { return jsonOut_(makeKpiSlideAndStore_('slides', true)); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'restoreArchivedPhotos') {   // 把「已寄出/<報告週>」的照片搬回待寄清單；range 省略 = 最近一次
    try { return jsonOut_(restoreArchivedPhotos_(e.parameter.range || '', e.parameter.captions ? JSON.parse(e.parameter.captions) : null)); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'removeKpiSummary') {
    try { return jsonOut_(removeKpiSummary_()); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'photoData') {
    try {
      var pf = DriveApp.getFileById(e.parameter.id);
      var pb = pf.getBlob();
      return jsonOut_({ok:true, name: pf.getName(), dataUrl: 'data:' + pb.getContentType() + ';base64,' + Utilities.base64Encode(pb.getBytes())});
    } catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }
  if (action === 'findWeeklyFile') {
    try { return jsonOut_(findWeeklyFile_(e.parameter.name || '')); }
    catch(err) { return jsonOut_({ok:false, error:err.message}); }
  }

  // 預設：回傳全部資料
  try {
    var data = getAllData();
    return jsonOut_(data);
  } catch(err) {
    return jsonOut_({error:err.message});
  }
}

// ─────────────────────────────────────────
// POST — 儲存資料
// ─────────────────────────────────────────
function doPost(e) {
  try {
    var contents = (e.postData && e.postData.contents) ? e.postData.contents : null;
    if (!contents) throw new Error('e.postData.contents is null');
    var payload = JSON.parse(contents);
    if (payload.action === 'uploadImage')     return uploadBulletinImage(payload);
    if (payload.action === 'saveMailConfig')  return jsonOut_({ ok: true, config: saveMailConfig_(payload.cfg || {}) });
    if (payload.action === 'uploadWeeklyPhoto') return jsonOut_(uploadWeeklyPhoto_(payload));
    if (payload.action === 'uploadWeeklyAttach') return jsonOut_(uploadWeeklyAttach_(payload));
    if (payload.action === 'uploadKpiSummary')  return jsonOut_(uploadKpiSummary_(payload));
    if (payload.action === 'uploadVesselFile') return uploadVesselFile_(payload);
    if (payload.action === 'findVesselFile')   return findVesselFile_(payload);
    if (payload.action === 'publishRoster')   return handlePublishRoster_(payload);
    if (payload.action === 'saveRosterState') return saveRosterState_(payload);
    if (payload.action === 'loadRosterState') return loadRosterState_(payload);
    // ⚠️ 只有「沒有 action、且帶有實際資料欄位」的請求才會存整包資料。
    //    2026-09-13 曾因一個未知 action 的測試請求落到這裡，把 A1:A18 全部清空（靠版本記錄還原）。
    if (payload.action) return jsonOut_({ ok: false, error: 'Unknown action: ' + payload.action });
    var result = saveAllData(payload);
    return jsonOut_(result);
  } catch(err) {
    Logger.log('doPost error: ' + err.message);
    return jsonOut_({ok:false, error:err.message});
  }
}

function uploadBulletinImage(payload) {
  try {
    var folder = getOrCreateBulFolder();
    var fileName = payload.fileName || ('bulletin-'+Date.now()+'.jpg');
    var dataUrl = payload.dataUrl;
    var parts = dataUrl.split(',');
    var mime = parts[0].match(/:(.*?);/)[1];
    var bytes = Utilities.base64Decode(parts[1]);
    var blob = Utilities.newBlob(bytes, mime, fileName);
    var file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    var fileId = file.getId();
    return jsonOut_({ ok: true, url: bulImageUrl_(fileId), fileId: fileId });
  } catch(err) {
    return jsonOut_({ ok: false, error: err.message });
  }
}

// ─────────────────────────────────────────
// 設備統計（DeviceStats 工作表）
// 欄位：type / key / count / lastSeen
// 只記作業系統、瀏覽器、裝置形態三種分類的次數，不記錄任何個人資料
// ─────────────────────────────────────────
function deviceSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName(DEVICE_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(DEVICE_SHEET_NAME);
    sh.appendRow(['type', 'key', 'count', 'lastSeen']);
    sh.appendRow(['meta', 'since', 0, new Date()]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function cleanDeviceValue_(v) {
  var s = String(v || '其他').replace(/[\r\n\t]/g, ' ').trim().slice(0, 30);
  return s || '其他';
}

/** 每次 incVisits 呼叫一次。p = e.parameter（含 os / browser / form） */
function recordDevice_(p) {
  p = p || {};
  var os = cleanDeviceValue_(p.os);
  var browser = cleanDeviceValue_(p.browser);
  var form = cleanDeviceValue_(p.form);
  var pairs = [
    ['form', form],
    ['os', os],
    ['browser', browser],
    ['combo', os + ' · ' + browser]
  ];

  var lock = LockService.getScriptLock();
  try { lock.waitLock(5000); } catch(e) { /* 拿不到鎖就直接寫，最多少算一次 */ }
  try {
    var sh = deviceSheet_();
    var data = sh.getDataRange().getValues();
    var now = new Date();
    for (var k = 0; k < pairs.length; k++) {
      var type = pairs[k][0];
      var key = pairs[k][1];
      var row = -1;
      for (var i = 1; i < data.length; i++) {
        if (data[i][0] === type && String(data[i][1]) === key) { row = i; break; }
      }
      if (row >= 0) {
        var newCount = Number(data[row][2] || 0) + 1;
        sh.getRange(row + 1, 3).setValue(newCount);
        sh.getRange(row + 1, 4).setValue(now);
        data[row][2] = newCount;
      } else {
        sh.appendRow([type, key, 1, now]);
        data.push([type, key, 1, now]);
      }
    }
  } finally {
    try { lock.releaseLock(); } catch(e) {}
  }
}

/** 回傳 { ok, since, devices:{ form, os, browser, combo } } */
function getDeviceStats_() {
  var sh = deviceSheet_();
  var data = sh.getDataRange().getValues();
  var devices = { form: {}, os: {}, browser: {}, combo: {} };
  var since = null;
  for (var i = 1; i < data.length; i++) {
    var type = data[i][0], key = data[i][1], count = data[i][2], last = data[i][3];
    if (type === 'meta' && key === 'since') { since = last; continue; }
    if (!devices[type]) continue;
    devices[type][String(key)] = Number(count || 0);
  }
  var sinceStr = null;
  if (since instanceof Date) sinceStr = Utilities.formatDate(since, 'Asia/Taipei', 'yyyy-MM-dd');
  else if (since) sinceStr = String(since);
  return { ok: true, since: sinceStr, devices: devices };
}

/** 在編輯器裡直接執行這個函式可以測試（會寫入一筆 Windows · Chrome · 電腦） */
function testDeviceStats() {
  recordDevice_({ os: 'Windows', browser: 'Chrome', form: '電腦' });
  Logger.log(JSON.stringify(getDeviceStats_()));
}

// ─────────────────────────────────────────
// 訪客清單（Visitors 工作表）
// 欄位：id / ip / os / browser / form / count / firstSeen / lastSeen
// id  = 前端存在 localStorage 的隨機代號（同一個瀏覽器固定不變；換瀏覽器或清除資料會變新的一個）
// ip  = 前端用 ipify 查到的公網 IP（同一辦公室網路的人 IP 會相同；查不到時為空）
// ─────────────────────────────────────────
function visitorSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName(VISITOR_SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(VISITOR_SHEET_NAME);
    sh.appendRow(['id', 'ip', 'os', 'browser', 'form', 'count', 'firstSeen', 'lastSeen']);
    sh.setFrozenRows(1);
  }
  return sh;
}

function cleanVisitorId_(v) {
  return String(v || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
}

function cleanIp_(v) {
  return String(v || '').replace(/[^0-9a-fA-F.:]/g, '').slice(0, 45);
}

/** 每次 incVisits 呼叫一次。p = e.parameter（含 vid / ip / os / browser / form） */
function recordVisitor_(p) {
  p = p || {};
  var id = cleanVisitorId_(p.vid);
  if (!id) return; // 舊版前端沒帶 vid 就略過
  var ip = cleanIp_(p.ip);
  var os = cleanDeviceValue_(p.os);
  var browser = cleanDeviceValue_(p.browser);
  var form = cleanDeviceValue_(p.form);

  var lock = LockService.getScriptLock();
  try { lock.waitLock(5000); } catch(e) { /* 拿不到鎖就直接寫，最多少算一次 */ }
  try {
    var sh = visitorSheet_();
    var now = new Date();
    var lastRow = sh.getLastRow();
    var row = -1;
    if (lastRow >= 2) {
      var ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
      for (var i = 0; i < ids.length; i++) {
        if (String(ids[i][0]) === id) { row = i + 2; break; }
      }
    }
    if (row > 0) {
      var cur = sh.getRange(row, 1, 1, 8).getValues()[0];
      var newCount = Number(cur[5] || 0) + 1;
      var firstSeen = cur[6] || now;
      // IP 查不到時保留上一次的 IP
      var keepIp = ip || String(cur[1] || '');
      sh.getRange(row, 1, 1, 8).setValues([[id, keepIp, os, browser, form, newCount, firstSeen, now]]);
    } else {
      sh.appendRow([id, ip, os, browser, form, 1, now, now]);
    }
  } finally {
    try { lock.releaseLock(); } catch(e) {}
  }
}

/** 回傳 { ok, total, visitors:[...] }，依最後造訪時間由新到舊，最多 VISITOR_LIST_LIMIT 筆 */
function getVisitorList_() {
  var sh = visitorSheet_();
  var lastRow = sh.getLastRow();
  var list = [];
  if (lastRow >= 2) {
    var data = sh.getRange(2, 1, lastRow - 1, 8).getValues();
    for (var i = 0; i < data.length; i++) {
      var r = data[i];
      if (!r[0]) continue;
      list.push({
        id: String(r[0]),
        ip: String(r[1] || ''),
        os: String(r[2] || ''),
        browser: String(r[3] || ''),
        form: String(r[4] || ''),
        count: Number(r[5] || 0),
        firstSeen: fmtVisitorDate_(r[6]),
        lastSeen: fmtVisitorDate_(r[7])
      });
    }
  }
  list.sort(function(a, b) { return a.lastSeen < b.lastSeen ? 1 : a.lastSeen > b.lastSeen ? -1 : 0; });
  var total = list.length;
  if (list.length > VISITOR_LIST_LIMIT) list = list.slice(0, VISITOR_LIST_LIMIT);
  return { ok: true, total: total, visitors: list };
}

function fmtVisitorDate_(d) {
  if (d instanceof Date) return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd HH:mm');
  return d ? String(d) : '';
}

/** 在編輯器裡直接執行這個函式可以測試（會寫入一筆測試訪客） */
function testVisitorList() {
  recordVisitor_({ vid: 'test-visitor-001', ip: '1.2.3.4', os: 'Windows', browser: 'Chrome', form: '電腦' });
  Logger.log(JSON.stringify(getVisitorList_()));
}

// ─────────────────────────────────────────
// 從改善單 Sheet 直接讀取即將到期資料
// ─────────────────────────────────────────
function getNcrExpiring(days) {
  var ss = SpreadsheetApp.openById(NCR_SHEET_ID);
  var sheet = ss.getSheetByName(NCR_SYNC_SHEET);
  if (!sheet) return { ok: false, error: 'NCR Sheet not found' };

  var raw = sheet.getRange('A1').getValue();
  var data = {};
  try { data = JSON.parse(raw); } catch(e) { return { ok: false, error: 'Parse error' }; }

  var records = data.records || [];
  var now = new Date(); now.setHours(0,0,0,0);
  var cutoff = new Date(now); cutoff.setDate(cutoff.getDate() + days);

  var result = records.filter(function(r) {
    if (r.status === 'Closed') return false;
    if (!r.deadline || r.deadline === '-') return false;
    var dl = new Date(r.deadline); dl.setHours(0,0,0,0);
    return dl <= cutoff;
  }).map(function(r) {
    var dl = new Date(r.deadline); dl.setHours(0,0,0,0);
    var diff = Math.round((dl - now) / 86400000);
    var defs = (r.defects && r.defects.length > 0)
      ? r.defects : [{description: r.description || ''}];
    var descriptions = defs.map(function(d){ return (d.description||'').trim(); }).filter(Boolean).join('；');
    return {
      type:           r.type     || '',
      number:         r.number   || '',
      date:           r.date     || '',
      deadline:       r.deadline || '',
      status:         r.status   || '',
      unit:           r.unit     || '',
      issuer:         r.issuer   || '',
      daysLeft:       diff,
      driveFolderUrl: r.driveFolderUrl || '',
      description:    descriptions,
    };
  });

  result.sort(function(a, b) { return a.daysLeft - b.daysLeft; });
  return { ok: true, records: result, fetchedAt: new Date().toISOString() };
}

// ─────────────────────────────────────────
// 一次性遷移：把舊版本 (整包 JSON 在 A1) 轉成新版本 (分開儲存)
// 在 Apps Script 編輯器執行 migrateOldData() 即可
// ─────────────────────────────────────────
function migrateOldData() {
  var sheet = getSheet();
  var raw = sheet.getRange('A1').getValue();
  if (!raw || typeof raw !== 'string') {
    Logger.log('A1 沒有舊版 JSON 資料');
    return;
  }
  try {
    var oldData = JSON.parse(raw);
    if (!oldData || typeof oldData !== 'object') throw new Error('not an object');

    // 檢查是否已是新格式（A2 也有資料）
    var a2 = sheet.getRange('A2').getValue();
    if (a2) {
      Logger.log('已是新格式，不需遷移');
      return;
    }

    Logger.log('開始遷移舊資料...');
    var result = saveAllData(oldData);
    Logger.log('✅ 遷移完成！儲存了 ' + result.savedKeys + ' 個欄位');
  } catch(err) {
    Logger.log('遷移失敗: ' + err.message);
  }
}

// ─────────────────────────────────────────
// 一次性備份：把目前資料以舊格式 (整包) 印出來給你保險用
// ─────────────────────────────────────────
function backupCurrentData() {
  var data = getAllData();
  Logger.log(JSON.stringify(data));
}

// ─────────────────────────────────────────
// 一次性還原：把備份 JSON 直接寫入 Google Sheet
// ⚠️ 注意：舊版 Code.gs 內建的備份字串是 2026-05-18 的快照，
//    現在執行會把目前資料整包覆蓋成四個月前的舊資料！
//    因此改成從「_備份」工作表 A1 讀取 JSON（先用 backupCurrentData()
//    印出來、貼到 _備份!A1，再執行此函式）。
//    若你仍需要舊快照，請從舊版 Code.gs 複製 backupJsonString 貼到 _備份!A1。
// ─────────────────────────────────────────
function restoreFromBackup() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName('_備份');
  if (!sh) {
    Logger.log('找不到「_備份」工作表。請先建立該工作表並把備份 JSON 貼到 A1。');
    return;
  }
  var vals = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues()
    .map(function(r){ return r[0]; }).join('');
  if (!vals) {
    Logger.log('「_備份」工作表 A1 是空的。');
    return;
  }
  var data;
  try { data = JSON.parse(vals); }
  catch(err) { Logger.log('備份 JSON 解析失敗: ' + err.message); return; }

  var result = saveAllData(data);
  Logger.log('✅ 已還原 ' + result.savedKeys + ' 個欄位');
  Logger.log('資料總覽：');
  Logger.log('- tasks: ' + (data.tasks || []).length);
  Logger.log('- bulletins: ' + (data.bulletins || []).length);
  Logger.log('- archivedBulletins: ' + (data.archivedBulletins || []).length);
  Logger.log('- events: ' + (data.events || []).length);
  Logger.log('- documents: ' + (data.documents || []).length);
  Logger.log('- sections: ' + (data.sections || []).length);
  Logger.log('- scheduleData months: ' + Object.keys(data.scheduleData || {}).length);
}


// ─────────────────────────────────────────
// 船舶檢查附件上傳到 Drive (自動建立子資料夾)
// 子資料夾命名: 英文船名_MMSI
// ─────────────────────────────────────────
function uploadVesselFile_(payload) {
  try {
    var root = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID);
    var folderName = payload.folderName || 'unnamed_vessel';
    // 找/建子資料夾
    var subFolder = null;
    var subs = root.getFoldersByName(folderName);
    if (subs.hasNext()) subFolder = subs.next();
    else subFolder = root.createFolder(folderName);

    var fileName = payload.fileName || ('attach-'+Date.now());
    var dataUrl = payload.dataUrl;
    var parts = dataUrl.split(',');
    var mime = parts[0].match(/:(.*?);/)[1];
    var bytes = Utilities.base64Decode(parts[1]);
    var blob = Utilities.newBlob(bytes, mime, fileName);
    var file = subFolder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    var fileId = file.getId();
    var url = 'https://drive.google.com/file/d/' + fileId + '/view';
    return jsonOut_({ ok: true, url: url, fileId: fileId, folder: folderName });
  } catch(err) {
    return jsonOut_({ ok: false, error: err.message });
  }
}

function findVesselFile_(payload) {
  try {
    var root = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID);
    var subs = root.getFoldersByName(payload.folderName);
    if (!subs.hasNext()) throw new Error('子資料夾不存在');
    var sub = subs.next();
    var files = sub.getFilesByName(payload.fileName);
    if (!files.hasNext()) throw new Error('檔案還在上傳中');
    var file = files.next();
    return jsonOut_({
      ok: true, url: 'https://drive.google.com/file/d/' + file.getId() + '/view', id: file.getId()
    });
  } catch(err) {
    return jsonOut_({ ok: false, error: err.message });
  }
}

// ═════════════════════════════════════════
// 排班相關功能
// ═════════════════════════════════════════
function rosterSS_() { return SpreadsheetApp.openById(SHEET_ID); }
function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
function pad2_(n) { n = String(n); return n.length < 2 ? '0' + n : n; }

// 排班表發布 → 寫到獨立分頁「排班表_YYYYMM」
function handlePublishRoster_(data) {
  if (ROSTER_TOKEN && String(data.token || '') !== ROSTER_TOKEN) return json_({ ok:false, msg:'通行碼錯誤' });
  var ss = rosterSS_();
  var tabName = '排班表_' + data.year + pad2_(data.month);
  var sh = ss.getSheetByName(tabName); if (!sh) sh = ss.insertSheet(tabName);
  sh.clear();
  var wk = ['日','一','二','三','四','五','六'];
  var people = data.people || [];
  var header = ['日期','星期','類型','假日'].concat(people.map(function(p){ return p.name; }));
  var rows = [header];
  (data.rows || []).forEach(function(r){
    var typeLabel = r.type === 'DUTY2' ? '雙值班' : r.type === 'DUTY1' ? '單值班' : '上班';
    var line = [r.date, wk[r.dow], typeLabel, r.holiday || ''];
    people.forEach(function(p){ var v = r.cells[p.id]; line.push(v === 'OFF' ? '' : (v || '')); });
    rows.push(line);
  });
  sh.getRange(1,1,rows.length,header.length).setValues(rows);
  sh.getRange(1,1,1,header.length).setFontWeight('bold').setBackground('#1c3a5c').setFontColor('#ffffff');
  sh.setFrozenRows(1);
  var ot = data.overtime || [];
  if (ot.length) {
    var startRow = rows.length + 3;
    var otHead = ['加班統計','休息日(六)','例假日(日)','國定假日','加班時數('+(data.shiftHours||0)+'h/班)'];
    var otRows = [otHead];
    ot.forEach(function(o){ otRows.push([o.name, o.sat||0, o.sun||0, o.holi||0, o.total||0]); });
    sh.getRange(startRow,1,otRows.length,otHead.length).setValues(otRows);
    sh.getRange(startRow,1,1,otHead.length).setFontWeight('bold').setBackground('#fde68a');
  }
  for (var c = 1; c <= header.length; c++) sh.autoResizeColumn(c);
  sh.getRange(sh.getLastRow()+2,1).setValue('最後發布：'+(data.publishedAt||new Date().toISOString()));
  return json_({ ok:true, tab:tabName, count:(data.rows||[]).length });
}

// 排班工具：跨裝置儲存設定（寫到隱藏分頁 _排班設定）
function saveRosterState_(data) {
  if (ROSTER_TOKEN && String(data.token || '') !== ROSTER_TOKEN) return json_({ ok:false, msg:'通行碼錯誤' });
  var ss = rosterSS_();
  var sh = ss.getSheetByName('_排班設定'); if (!sh) sh = ss.insertSheet('_排班設定');
  var json = JSON.stringify(data.state || {});
  sh.clearContents();
  var CH = 40000, rows = [];
  for (var i = 0; i < json.length; i += CH) rows.push([json.substring(i, i + CH)]);
  if (!rows.length) rows = [['']];
  sh.getRange(1,1,rows.length,1).setValues(rows);
  return json_({ ok:true, saved:json.length });
}

// 排班工具：跨裝置載入設定
function loadRosterState_(data) {
  if (ROSTER_TOKEN && String(data.token || '') !== ROSTER_TOKEN) return json_({ ok:false, msg:'通行碼錯誤' });
  var ss = rosterSS_();
  var sh = ss.getSheetByName('_排班設定');
  if (!sh || sh.getLastRow() < 1) return json_({ ok:true, state:null });
  var vals = sh.getRange(1,1,sh.getLastRow(),1).getValues().map(function(r){ return r[0]; }).join('');
  if (!vals) return json_({ ok:true, state:null });
  var state = null;
  try { state = JSON.parse(vals); } catch(e) { return json_({ ok:false, msg:'state parse error' }); }
  return json_({ ok:true, state:state });
}


// ═══════════════════════════════════════════════════════════════════════
//  📧 環保部門週報 ENV WEEKLY REPORT
//     每週固定時間自動寄出（預設週一 09:00，可在設定頁改成週一～週四的任一整點）
//     （追蹤事項 + 改善單 + 現場照片 + KPI 總結圖附件）
//     每週五 15:00 寄提醒信，提醒更新照片與 KPI 總結圖
//
//  部署後請在 Apps Script 編輯器手動執行一次 setupTrackerMailTrigger()
//  （會要求 Gmail 寄信、Drive、外部連線、翻譯等授權）。
//
//  GET action：
//    ?action=mailConfig                  → 讀取週報設定（含照片清單、KPI 圖）
//    ?action=trackerMailPreview          → 回傳信件 HTML（預覽用，不寄出）
//    ?action=sendTrackerNow[&to=email]   → 立即寄出（帶 to = 只寄測試信給該信箱）
//    ?action=sendReminderNow             → 立即寄一封週五提醒信（測試用）
//    ?action=mailLog[&limit=30]          → 寄送紀錄（工作表 MailLog；會順便到 Gmail 收件匣找退信）
//    ?action=findWeeklyFile&name=…       → 依檔名查週報資料夾內的檔案（上傳後備援查詢）
//  POST action（body JSON）：
//    {action:'saveMailConfig', cfg:{…}}                     → 儲存設定
//    {action:'uploadWeeklyPhoto', fileName, dataUrl}        → 上傳現場照片到 Drive
//    {action:'uploadWeeklyAttach', fileName, dataUrl}       → 上傳其他附件（PDF、Excel…）到 Drive，寄出時一起附上
//    {action:'uploadKpiSummary', fileName, dataUrl}         → 上傳 KPI 總結圖（改善單系統「匯出總結」會自動呼叫）
// ═══════════════════════════════════════════════════════════════════════
var SYSTEM_URL       = 'https://d9533472.github.io/NMDCEHS-e-system/';
var NCR_SYSTEM_URL   = 'https://d9533472.github.io/NMDCEHS-e-system/tpc-pipeline-improvement-system_30.html';
// 改善單系統的 GAS 網址（與前端 index.html 的 DEFAULT_NCR_URL 相同）。
// 改善單資料存在該 GAS 的 Drive JSON index，不是 NCR_SHEET_ID 的 SyncData 工作表（那是舊版遷移殘留）。
var NCR_GAS_URL      = 'https://script.google.com/macros/s/AKfycbyUtSGT-UfX8xYiw9C_0f3ciJN0inf3_Q8GX6FHi1qlN6YBPQ_LGcOLvH5ZjW9jZ0O7/exec';
var MAIL_CFG_CELL    = 'B5';   // JSON：收件者、開頭文字、提醒、照片清單
var KPI_CELL         = 'B6';   // JSON：{fileId, url, name, uploadedAt}（改善單系統自動同步／手動上傳的高畫質圖）
var KPI_PREVIEW_CELL = 'B7';   // JSON：設定頁「預覽備援版」產生的 Slides 圖，不會拿來當附件
// NMDC Energy 白色 logo（382×132 PNG，base64），信件頁首用
var NMDC_LOGO_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAX4AAACECAYAAACXpEA3AAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAAHYcAAB2HAY/l8WUAACnUSURBVHhe7d13mNxV1Qfwc753ZjcVSKgBlBZQelBCL6LAS0khhYAIUkQQeSAiRaUGEXnVCCioyCtNhCABEpKQYERBugoqigIRBUInkEQISXbnd7/n/WN+Eyc3s5st03M/zzNPnr3n/mZnZzJn7tyqJC8Rkd8CeESiKKoaM3Nm9mkRWU9EGMbLLBGRtvRGEflQVReLyLtm9qGqJiKSqKqFF0Y9Z2ZORLJmtraIbCAirSLSoqr9zKxNRF4WkaUislxEWK3XQb330wAcYGYXqup16S+OSiC5rfd+02w2++swFjWhuaM2loNmvCkqFXkTmlkLyd8B2COMlRtJExFLk76lHwS59LbUzF5T1UUi8i8zm2dmL2YymZdFZL6qLg3vL1qVmcHMhojIdiLycTPbUUSGmtkmqrpumvSR3lz6WiwVEZ/ePjSz91T1DRH5p5nNN7NXMpnMX0Tk1XJ+GKj3/i4A49L/GL8AcKGqzg8rRiIk9zWzaSLyI1X9PoD3wzpRE3hw/4wsWftEMXxWlmcPkglTfVilHKqZ+LuLpAewhORiEXlaVR8TkT+q6t/SbwpR/jXsZ2a7p9/c9jezj6nqYACZsG5PkKSILBaR+enz/5iq/k5VXw7rdseKxF8oIPk3VT0LwG9WrhqR3MPMfgegheT9uVzuq3369HkurBc1sFljNxOxSyWL4yXhC/La/B3l1KdzYbVyqOfEXwrJNhFZICKPquo0EXkCwKthvWZHslVVh5M8RkQOFJGPAmgN61VC2kBflH4YTxOR3wCYF9ZbHaxSAOxoZneR/AbJqvwxjQjAIZlMZnaSJMeYmYbxqMGYqcwefZiYzZYsjhcVEaPJNgPK9vW60QFoBbApgKPN7A4ze8p7f2culxtnZgPC+s2G5GCSx5nZA977BwCcBmDraiV9yb8GCmAwgINU9cdm9qT3firJz5hZNqzfkVUSv+TvfB1V/baZ3U5y6zAe5TnnNlfVW0heaWbrhfGoQdx55Noyc8z/CnGntLjtJMfKD7U2uDQBbQDgSAB3knwiSZILSQ4N6zY6kmuR/LKZPaKqPwewj3Ouasm+MwAGARhvZrO99w+Z2Slm1i+sFyqZ+AsAjCV5P8lRZtZp3TUVgAyAr5CcbmafDONRnZs1anfpl9wrrZnzBNpfchXpzm9qyNvBOXeZmf3ee38FyU3Deo3GzDJJkkwws4dU9UcAtgvr1AsALc65vUTkpyQfIjn6wQcf7HCcYbXJ3Dm3JcnbSV5Osn8Yj/IA7E1yFskvmVmHT3hUJ345vq/MPGKiqJslWewvOS/C2KvTW2k3xNfTD4BLzWxQWKcRkNyZ5DRVvQ3ALmG8ngEYbmZ37bfffr8iuWsYl64kfskn//7pizmLZN1+6tUagI3M7Mckr2+GFk/Tuu+IbaSv/4UorhLoepKL/TrlBmBjABd77+eS/HQYr1dmlk2S5CySDwAYUa7ZOdWW9kR8muSD3vtvpusI/hsv/mF1AHzKzOaS/Hxs1ZaW9n2emH5IHhDGoxq65BLIfWOPErE50oqxoqbiYyu/kpxzu5rZNO/95STXCuP1hOSGJG91zl3pnGuKMTvn3AAAF3nvH25vb9+zUN6txC/5xLaJmV1P8hqS64fxKA/AzmZ2V5IkX4+zo+rA7EPWl12fuUbEbhaX2VJyzC9jiioOwFoAzjezKSSHhPF6QHL3tJV/VBhrBs65nQDcT3KimWW7nfgl/0K2AviSmc00s33CeJQHYLBz7gozuy3OjqqhWWMPELbeJy3uyyLSR5LYtVMLAA4zs3vr7b2Qy+XGmNls59wOYayZOOfWMrMvisi6PUr8BQB2997PSJJkYmzVdixdGT07l8uNDmNRBd155AC5d/T5YjZdMpnhsZVfewCGk/x1W1tbXQyYkjwewM0ABoexZuO9/yeAY1X1rV4lfsl/igxS1SvN7GYz+2gYj/Kcc0MB3Oa9/zbJgWE8KrOZY3aQvm13StZdLk7Xiq38+uGc2yyTydy6dOnSzcJYNaXdHtcBqOuxh3IgOc85N0FV/yI96eMvJZ3He7T3fk4ulzs0jEd5APoD+IaZ3U1ypzAelcFPT8nKrLEniHGOtGQPFbM4TbMOAdi+tbX1NpLrhrFqMLMTzGwygD5hrNmQnKeqK5K+lCvxFzjntgNwZ5Ikl8RWbccAHGRms0keG2dHldHsMZvKJguuE7HrpSWzaezaqW8A9jazK8LySsvlciNE5OpGnarZHYWkD+CZ4vKyJn7Jv5gDnHOTzOwOktuH8SgPwCYkbyB5da1aPU1l5tjDhHaftLiTRDUbu3YaxhfSzc6qguRwANeLyErz2ptRR0lfKpH4C9IR/Fkkj47bPZTmnGsBcLqZzSDZEDs01p1fjh8sM8d8S2BTJeN2knYvYrGZ3ygAwMy+Z2YfD2PlRnKwmV0LoGZTSs1MvPdtJN8kOY/k70k+SfIZkq+RLMt5KN77f3aU9KWSiV/yL+rmZvZzklc16tLtagCwl5nNTDeCavo+x7K5b9yu0s/fI1lcIKr9Yiu/MQHYWES+HpaXm5ldBGC3sLzSSC4i+TDJySJyMICdVHV3Vd1LVQ9Q1U8D2D8t28XMjiH5M5J/T/fj75Z09s6RHSV9KbUff6WQfExVvwrgD2GsURTvxx/GyoGkF5EpqvoNAK+F8Sh155Et0jd3iqheKFlsWJEtFzIQSZLnpf/iHeWA35WlFRaqxn78JOeo6hMlxpIGiMjAtMujf/rvEBHZCEDV9+QiuVxVD67UEbAkx5vZlGr265N8BcB1ZjZVVeerarfOdUhXOu9iZqeIyLiubP/cWfdOsaolfsk/qLdV9RJVvbG7T0I9qHTiLyD5V1U9F8DcMLbGu3f8FgL/v5KVcWJw4iuQ9KV5Er+ZTQTww7A8ZGaZ9Fv5EFXdkuQnRWSUiGxXrWRJciaA0eU8YlDyf9s6JB8CsHMYqwSS81X1xyJyE4B3wnh3mZma2V5mdqmIfAqAC+tIvqU/L23p/zWMhSra1RMCsKGZXZNuYlazfrZ6B2AnM5uaJMkFa8IBF11iojJzzHjJJL+SVjdBvFQu6TeXkkkipKoJgAUA/qqq051zF6nqvgAOInktyYXhNRVwqJkdEhb2lpkdV8WkP0VV9wLwnXIkfcm/NgbgMQCHmNlx3vsXwzokXwAwvitJX6qd+CWf1LIATkinM8ZNzDoAYC3n3LdITiG5TRhfo9w9ZgOZOfoqgd0mzm2dH8ANK0XlBuB9VX3IOXdGkiT7k5wd1iknABkzGx+W9wbJIWb21bC83Lz3S7z35wE4AcDrYbwcVDXJZDJTkiQZRXJFl7n3/gVVHQ/gbytf0bGqJ/4CAMNITiN5Dsm+YTzKAzDCzO4jWdY3RMOYOXpfaeEsaclMFEVLHMCtjdbW1mdVdaz3/kySH4TxMjqM5CZhYS8cBWDzsLCcvPcfOOeOy2Qy31PV9jBebn369HkOwOEk55D8Z9rSfzas15maJX7JT2dc28y+Y2Y/X7Zs2RZhPMoDMNTMbvXef9fM1gnjTWnGiH4y44ivi+h0ackMl4RxBW6NAWjLZDLXqOrpJCuS4ABslI4t9JqZDTCz48LycvLet4vIRFWdHsYqSVXfBfB5AId0N+lLrRO/5F9oABjf0tIym+SIMB7lAegD4FyS95jZsDDeVGaP2k6QvUMyuEIcBldk1k5XmKrMW6Jh8ZoOwK2qOtF7X6lB70+FZT1hZvsC+ERYXk4ALsxkMjeF5dWgqu+q6r/D8q6oeeIvAPBxM7vDe39pHR/YUPMkAOCA9IjHk8wsG8YbnMqMMScKMVeyGFnTfXbMC0QSOeXpiiS3RgfgOlW9PSwvkz1I9nq3TDMbE5aVE8npqnp1WN4I6ibxS/4/U38AF6fbPdTjEY//FpGaT7FMD8P5GcmrzawpTgqSu8dsKrPG/FQycp1ksElN99lJcrZ1yya5m3f6Ss5q9iDqn6pOFpH/hOVlsImI9Grb5nRqalm+OZRCcqGqXt6I09Kl3hJ/AYBD0wHNz5pZzVvZBQDeBnCUmZ1PclEYr6b0iMcve+9nk9w3jDeU2UccLK12n2TwRTFtkaRGydYo4n0y7iP7LXtgz0nZYz+yX18Rqcoc9kYE4G8kbwzLewuAI9mrFbZmtoOIVHLc8KcAngoLG0VdJn7Jv/ibm9nNJL9fT61aVV0K4ApVHUfyz2G82pxzw81sWrq3eGNt9/DoqIEyc8xlYnqXZN1OkrB2++wwJ4MyA5If7niy/8VOE/t+tO96YmYmtfve0RC897+sxECvqm4blnXTTpVaeEZycS6Xq0m/frnUbeKXfPJvAXCW9346yYoO0nQXgAdVdUS6GM2H8WoCsK6ZfZ/kjQ1zGM70UbvIQtwjWVwoqgNrNoArJpLkbM9B27fP2e1iOWOLka19Mi118y2z3mWz2b+LyCoLispgs96c6mdmvf3g6Mxjra2tlfibq6auE3+Bc27vdKfPL5pZl1YiVgOANwCcBuBkkq+G8WoC4AB8luRskoeF8brx7JEtMmvMqZJxc6SPO1B8DadpWiJ91fGsrccms4ZfkN198DYVaSE2M1VdIiKV2H9rM1XtzZkeO4YF5aKqs8u9rUS1NUTil3xiG2Jm15G8juTGYbxWVJWqerOqHkby12G82gBsb2Z3kry47g7D+dX4LeSl3E1i8hNxuqG012oA10SYk636b+J/MexsvXK7E7ODWwfGVn4PqerMsKwMNjazHv3/Tbc52SgsL4d08VrNJ3j0VsMkfsknNaSt61n1NqAJ4FlVHS8il5JcGsarCUB/M5tkZr8k+bEwXnV2CWTWuNHS7udIqztGICq+JhlfxLwozY4csp/dP/xijN14z5jwe29BWFAGKiL9wsIuGiAiFRnvMrOXFi5cWJY9eGqpoRJ/gXNul3RA82wzq+hOmd2R7m0ySVXHk+z2arpySmf9HGpmc5IkObpms6NmHT5IZj0zWWC3Sws+VrtWvoiwXdZtWVuu2v5kuWWXiTp0wJDaPCdNJkmSZeU6QKQIRKSn63n6iUiPxwc6o6rz11133SVheaNpyMQv6YCmqk4m+XMz2zKM1xKAOap6CMmfV+AN0S0AtgBwC8nJVT/iccYR+4hlZkqLO0tE+tVsANco4ttln3V3lhmfPN8mbjlC+7q6aS80vEwm83655/MDgKr29FyAlkpNwwWwTFVr9B+5fBo28RcAOKoeBzQBvA7gZACnk3wzjFeTqrYA+KqZTTOzT4bxspsxop/MGnOOiM6QlszekqvhAC5z0te1yFlDx8qM4efLXut+PLbyy+/D9FZWPT2y1cxaKjiVsy0sa0Q9emLrDYCPmdmUdLuHnrYSyk5Vc6p6PYCRJB8M49UGYF/v/cwkSU4tcSJTecw6YltBZoqIflcyOqhmrfx0AHfLAZvKrbucJZO3PUEGZevmv0azKft6h/TIwZ7uArqsEmsLUk1xPkZTJH7JJ7W10u0e7iS5fRivJVV9GsBYkleQXBbGq8k5N0REfpzOjirf9rd2CWTmqM8JbY5k3SgR05q18o0iRhm78b4yZ7eLZNxGewq0af6r16OBZtbT/viOmIj0tC99qYhUqmW+QTNsI9907wYAh6VdP0fVbECzBFVd7Jw7X1WP9t4/H8aryTkHAF8ws5ll2QnxgZEbyqxnfizAjZLNbFa7Vn6+a2dwy0D53nYnypRdzpJt+tfNzN9m1r8X/fEdoYi8HxZ2haq2iUhF9tBJxxN7NM20njRd4pd8YvsoycJ2D3W1fz2AGc65Q0n+Mv06WzMAdiF5N8lze7xKctaoA2U5ZkuLO1VEW2p2HKKZCBPZbfB2Mn3X8+WcLY+QFjTb5qX1KUmSfuU+h9rMXl+yZEmPxg1U9d0KTTEV59xGIrJrWN5omjLxS/4F6gPgLBGZ3t7eXlcvlKq+rKrHm9lZJN8L49UEYLCqftfMfrFs2bKhYbxDtx6ylswcc5Gou0eymU/UdDdNS6QVGTl9i5Eyc/j5su/gSq7Wj0KZTKbs24So6ssDBgzoaR+/iMgLYUG5VHq752po2sRfZH/nXN3tX5+eZvRDVR3lvX88jFdbehjOfSRHrLaLbNroYbJOy1Rx+k1BLffZyXftbN5viNw47Ez5wfZfkA1a1g5rRBVmZgeGZWXwbwA97qdX1WfCsjL6DMn1w8JGsiYkfgGwYbrdw49IbhjGawnA4865ESR/WOuBXwDbmNkUkpely95X9tQpWblvzMmSxX3S2nKwmEntVuBSxLyMGrKXzN7tIjlm433FlX8AV9Nb1IF0W5Ddw/LeUtV/hGXdVLFxNABbiEhdTR/vrrK/U0Ik7yM5OyyvNgBZAF80s1+R3DuM15KqLgJwlpmdQLJHR6mVC4ABAC4gOZXkfze6mjHio/LmOzeI6E/EYWNp97Xr2mFOBmUHyOUf/7zcscvZsu2ATcMa5UIRqenOq/VOVbcp97736aLH3n4LfpJkxXbQNLNz62m7+O6qeOIXkXkAjkj3sOlNn11ZANiZ5N1tbW07h7FaUlVmMpk7083eqnpwcykADiE5x8yO3GraUR8RzcyRFneciGRqNoCbb3/bDmttZTN2u0DOHzpOqrACN7b4O0HyGADlnt74r962+AG8JyJ/C8vLBcD2JM8NyxtFNRJ/Nl3INElVR5P8U1ihBgZns9m6/LQG8AKAz5rZed77Hk1nKxfn3CZmdst1e53/I3Ecmh/ArVEz36mIZ9uWfTacNWf4BR/sM6gqA7ixq6cTJLcVkRPC8jJ4XFV7vQUEgBlhWTmZ2Wm5XK7306FroBqJfwUADwI4nOR13vuKzLPtClVlkiQ13UOnM6q6HMD3AIwg+ccwXk2q2ndw64BPw2eyNenbURFpcSLkfEk+PPEfe1/9tU36rlejrxxRMTM7HUCvD0UvRpKqOi0s7wkzm1PJrlPn3EAAt9XqkCgzayG5xWonY5RQ1cQv+UTyFoAzABxPcn4YrxLLZDJ1nzwAPJKe8vWTCi5BXy0V9aI1aOpDRVRNlufuF5NDZOwDU1paWkiy6v9vo5WRPFlEvhiW9xaAP6vqb8LyngDwtohUtNsUwMZmdqOZbR7GKsnM1Hv/VTN7PEmSUWF8dWryBlLVBMAUAP9D8t780aZVZenAXd0D8A6AM1X1RJKvhfGmlYWI2Qfi7RKhTZAR058Lq0S1kcvlxpnZD8u9aEvyCW2KqpbtPIskSW4i2dOtH7okHTes2vGwZpYhebVz7goAGwH4GcnPhPU6U5PEX6CqzwM4muR5NVjI1BCJX/77QXl7kiSHkrwvjDcVaD7pt/u/irfxMnLaZXLEjJpPCohWdC18AcB1FRjQFZKviMhdYXlvtLa2PisiFT8YHcDOZvYbkqf2dFfRrjCzj5K8CcCZhTIA65nZrST3X7l2xyr2ALtKVZdnMpnvee9He+9/H8YrpGFa/MVaW1ufBTDBzC6u9cBvRTiIUBJp5w3SykNl1PSGP+KuWZD8GMnbzex6ABWZGKGqVwJ4JSzvLQCTSb4elpcbgHXM7MckbyG5QxjvDZJ9kyT5PMkHARwbxtOjae/o6smENU/8BS0tLY+l2xdfRXJ5GC8za9T52aq6FMBlzrlxJP8axhtSYQDX+9dF5EvyxvzT5OAZb4TVouqaN29eK8m9vPdXm9mDAMYBqFTOeHrx4sW3hIXloKrzVfW7YXklpMfDHmtmj3vvbyK5i5m5sF5Xmdkgkp81s986524B0OGhUwA2MrPbSa52i5pKvYg9AmCBc+6rqnosyX+G8TJqyBZ/MVV9QFUPJ3kjyYb8EBNJu3YAkeXJA5KzETLinhvk1KdrNuOrCXXp/4aZwcwGkNyG5OFmNmmrrbZ6IE34EwEMCa8pF5LtZnbZ4MGDez2FsyOqej3J+8PySgEwEMAJZvYEybkkzzezT5nZ2maW7WgmTtqdNsTMjvDeT/be/9HMbgOwR1i3FACbmtk9ZjYsjBVT7/1dAMaFgXIhea1z7oywfHXMbEuS3xaRCQBKPkk9RXKJqu4H4M9hrNGYmfPen6SqkwBUZA/iP//npfd3ffTsARRDWae1ZyDi/VIx+b4szX5fJkxd7Rs/7XL4g3Ou3Pu/r4Lk8wB2VNWKTP1N3+S/6+qbuidI/lpVHy1x8E4mPZt2YPpvPzP7mIhsqqp9APS4ldpdJCc75yq+GIrk9mY2t1Lvk9VJVyS/YWYvqepbIrJQVd82sz7pa7C+iAwVka1EZJ3efLsi+YKqjgdQ8uzvuk38kr+2leQpInKBc65se+yQ/EBV9wHQHF0l+SQyjORkAN0a3e+Ksid+FZGME2lP/i7Kr8mIGV0esI6Jv7mQfBzACFVdFMYqgeTRZnZrpY5mrCckX0iSZHw6wL2SHn+iVEO6g+U16UKmh8N4LzR8V09IVf8CYBzJb3vve7SPeVU4iIgmksvdJokd2p2kHzUXkq+q6hnVSvqSzyl3qOqksLwZAfiYc+6XpdYY1HXiLwDwFIAjynV0IYCmS/yST/7/AXAhgKNqfcpXSRmIJMk74nmGLG05Scbc+2pYJVozkHxLVY8CUPUtXABcTvKKsLwZOee2895PDY9ZbYjEL/mktig9unACyb+H8e4gaaradIlf8s+TAbgv3WTttlqf8iWSDuBmIJLwd+IwQkZNv04mTK3ZSuSottKu1i8AeCKMVQuASST/LyxvRs65Xc1sqpltVChrmMRfAGCWqh5C8lbvfY/7Xs2s9gmxggC88vDDD59gZhNJvh3GqyYDEbMPpd1/V3I8Qg6bVtO9h6La8t6/QnI0gJpu1a6q7ap6Bsn/JVn1rQOqDcCeInIHyQ2kERO/5P+I1wCcBOC0Hi7MaMquntABBxyQZDKZa1V1JMnHwnhFqebn5ifJ80I5RkZN/5qMuXdxWC1ac5B8AsCIbDb7YBirBQBtzrlvqOoFa0LyF5H9Sd7zwQcfbNCQiV/yn9gJgJ+lc9m7u8KzYRdw9QSAP6ZbYk82sx4fZ9dlGRVRUtpzd4jPHiYjp1V0e9yovpFMSN6gqmM6ml5YSwCuUNXPee8rckB7PVHVRf3793cNm/gLADyjqkd67y/uxmZMa0SLvxiA99K50p8jOS+Ml00WIom9J14mSv91TpTRd70UVonWHCRfV9XjnXNfTHfLrEsApjjnDibZ8Gt7SvHet5P8pqoeDeDNhk/8kn/R3s9kMpcBGCMiT4fxDqxRib8AwN0ADiV5t/dlPEqrsLlazj8iXkbIyOnXygG3VHrrjahOkVxO8k5V3R/A7Wljq66p6l9U9aB0G/SmWT1O8h8AjnTOXQLgQ2nUPv6OqOoDIjKC5HWr2b9+jWvxF1PVfwP4PIBzSC4M492WhYhxmbQnV4r0Gy2jpz0ZVonWDGm3zixVPRjA0QD+FdapZ+k34y+nXciN3vr/T7qoc5/wNLKmSvyST2pvATgj3b++o53+1ujEL/nnaSmAqwCMJtmzRK1p0m/jv8TkWHlq2Lky4vaqLcaJ6kfawn9IVccBGJMeIlT3rfyOAPi1qu5rZheQfCeM1zOS7STvEpHPOOfOLbVArukSv/x34Pd2VT2UZKmBxTU+8Reo6qPprqjXkOz6wK/T/Myddn+3qB4qI6bfI5deGp/TNYz3/m2S16vqgXffffeBAGZUaouLagPwIYBvA9hdRL5Dsq4Hf9MP37kADnfOHamqHXZ7N2XiLwDwnKoenR5cXrwBWEz8RVT1XQBfMbMTSXY+GFto5ee4ULw/R9zyz8nIeyq5k2pUZ0guIDndzE7J5XJ7OOdOBfDYhAkTmnKmnKq+rKpfV9W9SH6T5D/qafonybdI3ui9P+i5554bmXZ5d6qpE7/kk/+y9ODykUGXRkz8RVSVmUxmCoDDSM4q+R9bNb/XTnvypIiMlpH3fl8Ou7/r3xKihkTyA5K/J/ljM/u8qg5P9+b/v759+74c1m9WAF5MB0iHq+p4EZnqva9JNxDJJSTneu/Pbmtr280594WWlpZHd9hhh87GNldAFZJ/GbZz7D0AjxS6NESkXVXr4nHVG1V9XlWPVtULvPf/PfLQAWLSJu3JteLaRsmo6Y+udGHUbeme7HXx/5CkkVzivX9RRH5H8udmdomZjVbVnVX1AOfc6QBuBfBKs2550hXp+Ng9InIUgE+Y2XiSPyL5jPe+13uJlZL2288jOc3MzlTVYQBGZDKZK/v169ftPa+U5OlmtqeIVGL6UouqzgZwWxiolfTAiQNU9SlVXe3+72uyXC53oHPuO39a9O+ddnv8a69Rc+fJ0tZ7ZMLUmn2lX758+bbZbPb3AAaGsXIj+UK6LXMl3huS7pF/IcltRaSS/eImIu0i0pb+nmUikqjqAlVdZGYLRGRBW1vbwtbW1oUi8iGA+E2umxYsWDBwvfXWW9/MhpvZJ0RkWxHZ0Mw2UNWNAPQJrwmR9Gb2Zrpf/2si8iqAP5nZU6r6moi8X44P3bpobUT1i+SGLy5940sH/umyqfP3++k/wni1kfyImf0kPUCk12+ATmRE5N8ATlLVmn3QRY0rPXS9z5IlSwb2799/gIj0T//fFg6/aRWR5SKyVFXbzGxJmtjfN7MPCnPuKyEm/qjh9OYM025q2l1coyiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoqjqNCyIoiiKys/MnIi0mllfVfVmllPVdlXNhXUrLSb+KFpDmNkgkhNFJCsiFsZLUBGhqt4KYF4YlPx9HigiB5JMCmUAMmb2MIDZK9f+LzPbXES+lF4HVf1QVX+qqu+GdUVESO6rqocX/57VcKr6enqfqyTWp556Kjts2LAvq+pGIuLDePp3vy8ib4rIa6r6hKq2h5VWx8yyZraPmX1aRPYQkc1FZJCZmYgsUdU3ROQ5AL8Skbmq+p/wPiT/929C8mRVbUlfOwWQM7ObALwS1i8geaiq7l943gBkkiT5bVgviqImZWZbeu/brRu89yQ5MryvAu/95eE1lr9uHsmtwvoFJPcNLllMctuwXoGZfT2ov1re+2dI9g/vS/K/v2+SJM+H15TivU+8978neTrJgeF9dYTkft77ud77tvA+Qz7vRTM7Jf1mEN5XX+/93SWuuzasW7B8+fKtkyR5Naj/BslPIKwcRVHTooh0tcVcYB20iAsYFki+Zbm1mZ0TlneEpKlqh99CzKzk71mNDu8zLe/ScwHAAdhNVa81s1tI9g3rhEieqqozABwEoCWMh5C3lYj81MyOLxFfpqrne+9Xat2b2XHt7e17F5cVZLPZc5xzmxZ+Tp/jSwH8KSb+KIo6o977nuaJ40n+T1hYRWpmXe7OJpmQXJ7eSn7QABijqhPD8mIkTzKza0Rk7TDmvU9Ivknybe/9Kl1HJOeo6oywXPK/+wUR+VbxY3POreWcO8/MssV1SR4sIscVl4nINBG5WWIffxStOUhuYWbPF1qgJE1E/k9VnxWRTFg/zQ9eRKZ31I/svf8mgIvC8gLv/aPOuZGquri4PO2zf7jo58UA9lTV54vrFZA8T1W/U/TzG6r6/fQbR6k85kTkLVW9Q1VXadmbWR/v/VPOue0LZSQvV9UbVLXVzJyqDiE5XkROArAisXrvf++c+7SqLl1xh6m2trZhmUxmLoD1i8u9968C+G4ul3som80uFhHJ5XKDstnsfmZ2KoAdvfePO+fGqepbxdcWM7MWkrcBGF8oI+kBfFZVp6Z11haRe0Vk/0Id7/0bAA4B8LdCWRRFawAz29x7v7Sov9eTPCis1x1hH7/3nsU/m5mRXKXLJ+zj994vJLlNWK+A5HnF9ZMk+buZ9fSbiJhZnyRJni2+T5Knh/Uk/zfeVFwvSZKFJD8S1pN83Z8X17X833Y/ya3DugVmtp73/ttm9vEwVgrJHbz384t/R5IkfzCzQSIiSZKcVRyz/N92ZvF99PiJi6KoKZRqLXdHa/DziySfKS4ws3OWL1/e4cBtiiKyyuybKiuZD81spW8hqtqn1DckkkNFZERQ9rKqngbgn8XlxVT1Xefc+R192wkBeFZVLy8uc84NN7PPktxMRM4ujpG8V1V/VlxW8g+Noqj5LF++XINWsorIOiQHmtl64Y3k+mm3QWfain8A8AaAy4PpnRtms9mLS81WKYJ0mmlXIX2M64aPu/DYSYYfSquzyiA2yYGq+pmgeIGIrNLNIyL7ARhUXKCq3wLwUnFZOajqjSRXGgsws6+a2Y+cc5sUyrz376nqpWG3VG8/7aMoahBpH/9zAFYkRJKviciHHeSCFhF5xDn3+TBQEPbxe++fdM7tTfJmACsGF0nmVPUYAHelP/e2j3+5iMxfudZKWlT1bAD3hAHpuI//TlV9MP0Acma2sZl9yjk3vPhakrMBjFLVlT4ovPdXAfhK0c/vAvgEgFeL60m+O2aCqh5Y4luOikhOVS8H8E4QW4mZDSM5E8CKmTshMzsXwOSwPIqiNcSyZcs2T5JkRR9/Fz3UwYeCSD65XVZc2Xv/pOST4/Yl+qH/QnL9NB728S/qrI877OPvCpInh/dTUKqPvyu8920kDw3vT/LPxS1B3SdeeumlPmE9ST8kiusWS3/HduE1pZA8M7y+wHs/t6N1B7GrJ4rWEH369BHVDnN4SenMn5Jz4TsD4O9m9oPiMufczmbW6VTIMuv24+4MySXpt4g5YSy1UpI1M5/L5Tp6DCWni3aXqv6M5CqPh+QiVb0EwAdhTGLij6I1SzivneRSku93cFuedgN1pqPEJs65G0g+EhSfZmbDSnRxdAtJX+LxFt/aRGSVefKdSe8zF87hJ9lO8kpVPRhAhytlRWSlKauqOmTo0KEdLd7q3idwB1R1qap+g2T4Ol0D4ImgbIWY+KNoDZEm/RXv+XQl55mqOkxVdwtvAHZR1dNWvpdVdDggq6qLVfUS7/3yQhmAwSJyvoiEWymYma0y374TL+ZyuT1UdXj4uNPHPiydy94dN6jqfqo6MUj+WZKPdJZIJf+3hWMOG6tqySmqqjrVzL5iZl82s4tILgvrdJWq/iscbFbVF4p/jqJoDRX28afz+A8O63WH935y0K/8ZIk6PwnqtHnvbwzK3iW5RXhtQdjHX6F5/GensYz3fm5xzHv/18L4REfM7FPF16TXrdTdVcqHH364aZIki4qu6XIfv+R/7wDv/TvFv5dkuGp3JT1+4qIoagq97XJYbZcNgO+QXDGPPV05HM4U0nS1bS1B8q3lRFUnk1wxawfAjqpacoFXgZk9TfLPQfHJJMcEZSvp23e1W/+UXUz8UbSGaG1tVVUN5/H3J9lKcq2ObmbWr+ia0GoTv6q+bGaT04FikXwiDZM8VHWVRVEdSTdZW4vkwPDxBo+9w66ozqjqAyKy0qApyYkkP1FcVgzAB6r6o6Csn5ndTvIiM1tlho+ZwXv/yXRRWNXExB9Fa4g0WRYnXzWzn5jZC2b2tw5uL5D8STgoXKSj8pU4534hIveH5b0wlOQzZvZsicdcuP1TRA4PL+wKVaWqXlHc9w5gHTO7dDUL0W4nObe4AEAfM7uU5FPe+6tJfoXkWd77q7z3jwH4JYCqJv4oitYQ4V49XeW9v7+j/vSO5vGXQnKPdL7+Kioxj9/yfd3HhvclHffxnxvWC+fmp/UmhPWKmdnmSZL8Kbyuq2IffxRFZVNiy4YumzRpUlhUUmf3D+BJEbkuLO+iLn2z6A5ddVFD+LOo6g9ILikuM7NvmtlGxWXFVPVl59xhJO8OY130ioiUnH9fLh2+SFEUNZfW1tZERF4n+QbJ17t4WyAi706aNKnkfH1VXZ6uBViYLnBaaS57CMAPSP4hnWu/kORCEfmPiCwys87GC94n+V6Jx9fZ7T1VXSlpF5iZAViQPoa3SS4Kp0RK/vH+SUR+RnJxWu9tMxtiZp8L6xZT1bdU9TgzG0vyt+n9l0TSzOwdkr8ys5NVdd9S2zysxiIR+U/hdRCRTqeHrvIJF0VRczKzjIhsHJZ3Ju3bX9bRvjEk11fVdc3MVFXNbFlHe/cXkByiqmtb/txZSa9LVPWVUufjSv6atURkUEcnapWSPvZ3AKySBM1MzWwTEWnN/3pTVV2oqqsk6HSjthVTOdP7be9qcjazFjPbTFWHichWJNcWkUz6IfmaiPw7Pdd3frj/T1eYGcxsS1XNFL0Or3e0ajeKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKoiiKmtX/A2KTdlqPWTeMAAAAAElFTkSuQmCC';
function nmdcLogoBlob_() { return Utilities.newBlob(Utilities.base64Decode(NMDC_LOGO_B64), 'image/png', 'nmdc-logo.png'); }
function nmdcLogoDataUrl_() { return 'data:image/png;base64,' + NMDC_LOGO_B64; }
var MAIL_TZ          = 'Asia/Taipei';
var WEEKLY_FOLDER    = 'EHS-Weekly-Report';
var TRANSLATE_SHEET  = 'Translations';
var MAIL_LOG_SHEET   = 'MailLog';      // 寄送紀錄：時間/類型/來源/收件者/CC/主旨/結果/說明/退信檢查/檢查時間

var MAIL_DEFAULT_CFG = {
  enabled:         true,
  to:              'raymond.huang@nmdc-group.com, Sean.chu@nmdc-group.com, Jacqueline.peng@nmdc-group.com',
  cc:              'NMDCTaiwanEHSgroup@NMDCGroup.onmicrosoft.com',
  senderName:      'NMDC Environmental E-System',
  intro:           '<p>Dear Chris, Sam</p>' +
                   '<p>Please refer to the attached weekly report from the ENV Department for this week.<br>' +
                   'You are also welcome to discuss with us if you have any suggestions or comments.<br>' +
                   'Thank you all for your continued support.</p>' +
                   '<p>BR,<br>Paul Tong</p>',
  translate:       true,
  reminderEnabled: true,
  reminderTo:      'paul.tong@nmdc-group.com',
  sendDay:         1,      // 自動寄出的星期：1=週一 … 4=週四（台北時間）
  sendHour:        9,      // 自動寄出的整點：0～23
  photos:          [],     // [{fileId, url, title, location, date, uploadedAt}]
  attachments:     [],     // 其他附件 [{fileId, name, size, mime, uploadedAt}]
  incidents:       [],     // 事故通報 [{id, type, at, location, contractor, desc, action, tracks:[{item, owner, due, status}]}]
  specials:        []      // 特別事件（得獎、表揚…）[{id, title, date, location, desc, photos:[{fileId, url}]}]
};

// ── 寄送時間 ──
// 只開放週一～週四：報告期間一律是「寄出日前一個完整的週一～週日」，週五 15:00 還要寄提醒信，
// 週五以後寄就會變成寄「還沒過完的這一週」，規則就亂了。
var MAIL_DAY_ZH = ['週日', '週一', '週二', '週三', '週四', '週五', '週六'];
var MAIL_DAY_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
function mailSendDay_(v)  { v = parseInt(v, 10); return (v >= 1 && v <= 4) ? v : MAIL_DEFAULT_CFG.sendDay; }
function mailSendHour_(v) { v = parseInt(v, 10); return (v >= 0 && v <= 23) ? v : MAIL_DEFAULT_CFG.sendHour; }
var _mailSchedCache = null;
// { day, hour, zh:'週二 10:00', en:'Tuesday 10:00' }；不帶 cfg 時讀已儲存的設定（同一次執行只讀一次）
function mailSchedule_(cfg) {
  if (!cfg && _mailSchedCache) return _mailSchedCache;
  var c = cfg || readJsonCell_(MAIL_CFG_CELL) || {};
  var d = mailSendDay_(c.sendDay), h = mailSendHour_(c.sendHour);
  var hh = (h < 10 ? '0' : '') + h + ':00';
  var r = { day: d, hour: h, zh: MAIL_DAY_ZH[d] + ' ' + hh, en: MAIL_DAY_EN[d] + ' ' + hh };
  if (!cfg) _mailSchedCache = r;
  return r;
}
// 依寄送時間重建 weeklyTrackerMail 觸發器（只動這一個，週五提醒不動）
function installWeeklyTrigger_(sched) {
  sched = sched || mailSchedule_();
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'weeklyTrackerMail') ScriptApp.deleteTrigger(t);
  });
  var wd = [null, ScriptApp.WeekDay.MONDAY, ScriptApp.WeekDay.TUESDAY, ScriptApp.WeekDay.WEDNESDAY, ScriptApp.WeekDay.THURSDAY][sched.day];
  ScriptApp.newTrigger('weeklyTrackerMail').timeBased()
    .onWeekDay(wd).atHour(sched.hour).nearMinute(0).inTimezone(MAIL_TZ).create();
  return sched;
}

// Outlook 桌面版用 Word 引擎排版：字型不會從外層繼承，且中文一律用「東亞字型」（預設新細明體）。
// 所以每個 <td>/<p> 都要自帶字型，正黑體放第一個，並加 mso-fareast-font-family。
var TRK_FONT = "font-family:'Microsoft JhengHei','微軟正黑體','PingFang TC','Noto Sans TC','Segoe UI',Helvetica,Arial,sans-serif;" +
               "mso-fareast-font-family:'Microsoft JhengHei';mso-ascii-font-family:'Microsoft JhengHei';" +
               "mso-hansi-font-family:'Microsoft JhengHei';mso-bidi-font-family:Arial;";

// 上面這串每個元素都要寫一次，一封信會出現 500 次以上，光字型就佔掉 14 萬位元組，
// 直接撞到 Apps Script「電子郵件內文大小」200KB 的上限（錯誤：Limit Exceeded: Email Body Size）。
// 但 Outlook 的字型其實是靠頁首那段 <!--[if mso]> 的 !important 樣式在管（table,td,p,a,span,div,li 全含），
// inline 這串只有非 Outlook 的信箱在用，而那些信箱會正常繼承父層字型。所以組完信後做一次瘦身：
//   <td>/<table>/<body>：留完整字型清單，只拿掉被 mso 樣式蓋掉的 mso-*（Outlook 根本看不到這幾行）
//   內層 <p>/<span>/<a>：改成短清單（仍明寫字型，不靠繼承），外觀一樣
var TRK_FONT_BOX = "font-family:'Microsoft JhengHei','微軟正黑體','PingFang TC','Noto Sans TC','Segoe UI',Helvetica,Arial,sans-serif;";
var TRK_FONT_IN  = "font-family:'Microsoft JhengHei','PingFang TC','Noto Sans TC',Arial,sans-serif;";
function trkSlimFont_(html) {
  return String(html).replace(/<([a-zA-Z]+)([^>]*)>/g, function(tag, name, attrs) {
    if (attrs.indexOf(TRK_FONT) < 0) return tag;
    return '<' + name + attrs.split(TRK_FONT).join(/^(td|table|body)$/i.test(name) ? TRK_FONT_BOX : TRK_FONT_IN) + '>';
  });
}

// ── 設定讀寫 ──
function normalizeMails_(s) {
  return String(s || '').split(/[,;\s]+/).map(function(x){ return x.trim(); })
    .filter(function(x){ return x && x.indexOf('@') > 0; }).join(',');
}
function readJsonCell_(cell) {
  try { var raw = getSheet().getRange(cell).getValue(); return raw ? (JSON.parse(raw) || null) : null; } catch(e) { return null; }
}
function getMailConfig_() {
  var cfg = readJsonCell_(MAIL_CFG_CELL) || {};
  var D = MAIL_DEFAULT_CFG;
  var pick = function(k) { return (cfg[k] != null) ? cfg[k] : D[k]; };
  return {
    enabled:         cfg.enabled !== false,
    to:              String(pick('to')),
    cc:              String(pick('cc')),
    senderName:      String(cfg.senderName || '').trim() || D.senderName,
    intro:           String(cfg.intro != null ? cfg.intro : D.intro),
    translate:       cfg.translate !== false,
    reminderEnabled: cfg.reminderEnabled !== false,
    reminderTo:      String(pick('reminderTo')),
    sendDay:         mailSendDay_(cfg.sendDay),
    sendHour:        mailSendHour_(cfg.sendHour),
    scheduleZh:      mailSchedule_(cfg).zh,
    photos:          Array.isArray(cfg.photos) ? cfg.photos : [],
    incidents:       Array.isArray(cfg.incidents) ? cfg.incidents : [],
    attachments:     Array.isArray(cfg.attachments) ? cfg.attachments : [],
    lastSentIncidents: Array.isArray(cfg.lastSentIncidents) ? cfg.lastSentIncidents : [],
    specials:        Array.isArray(cfg.specials) ? cfg.specials : [],
    lastSentSpecials: Array.isArray(cfg.lastSentSpecials) ? cfg.lastSentSpecials : [],
    lastSentAt:      cfg.lastSentAt || '',
    lastSentRange:   cfg.lastSentRange || '',
    autoSkip:        weeklySkipReason_(cfg),     // 非空字串 = 下一次自動排程會略過，設定頁要讓人看得到
    updatedAt:       cfg.updatedAt || '',
    saved:           !!Object.keys(cfg).length,
    kpi:             readJsonCell_(KPI_CELL)
  };
}
function saveMailConfig_(cfg) {
  cfg = cfg || {};
  var old = readJsonCell_(MAIL_CFG_CELL) || {};
  var truthy = function(v, dflt) { return v == null ? dflt : !(v === false || v === 'false' || v === 0); };
  var photos = Array.isArray(cfg.photos) ? cfg.photos.map(function(p) {
    return { fileId: String(p.fileId || ''), url: String(p.url || ''), title: String(p.title || ''),
             location: String(p.location || ''), date: String(p.date || ''), uploadedAt: String(p.uploadedAt || ''), framed: !!p.framed };
  }).filter(function(p){ return p.fileId; }) : (old.photos || []);
  var incidents = Array.isArray(cfg.incidents) ? cleanIncidents_(cfg.incidents) : (old.incidents || []);
  var specials = Array.isArray(cfg.specials) ? cleanSpecials_(cfg.specials) : (old.specials || []);
  var atts = Array.isArray(cfg.attachments) ? cfg.attachments.map(function(a) {
    return { fileId: String(a.fileId || ''), name: String(a.name || '').slice(0, 200), size: +a.size || 0, mime: String(a.mime || ''), uploadedAt: String(a.uploadedAt || '') };
  }).filter(function(a){ return a.fileId; }) : (old.attachments || []);
  var clean = {
    enabled:         truthy(cfg.enabled, true),
    to:              String(cfg.to || '').trim(),
    cc:              String(cfg.cc || '').trim(),
    senderName:      String(cfg.senderName || '').trim() || MAIL_DEFAULT_CFG.senderName,
    intro:           cfg.intro != null ? String(cfg.intro) : (old.intro != null ? old.intro : MAIL_DEFAULT_CFG.intro),
    translate:       truthy(cfg.translate, true),
    reminderEnabled: truthy(cfg.reminderEnabled, true),
    reminderTo:      String(cfg.reminderTo != null ? cfg.reminderTo : (old.reminderTo || MAIL_DEFAULT_CFG.reminderTo)).trim(),
    sendDay:         mailSendDay_(cfg.sendDay != null ? cfg.sendDay : old.sendDay),
    sendHour:        mailSendHour_(cfg.sendHour != null ? cfg.sendHour : old.sendHour),
    photos:          photos,
    incidents:       incidents,
    attachments:     atts,
    lastSentIncidents: old.lastSentIncidents || [],
    specials:        specials,
    lastSentSpecials: old.lastSentSpecials || [],
    lastSentAt:      old.lastSentAt || '',
    lastSentRange:   old.lastSentRange || '',
    updatedAt:       new Date().toISOString()
  };
  // 特別事件被刪掉的照片也丟垃圾桶（上次寄出的備份還用得到的不丟，「↩ 還原」要用）
  var sevKeep = {};
  specials.concat(clean.lastSentSpecials).forEach(function(x) { (x.photos || []).forEach(function(p){ sevKeep[p.fileId] = 1; }); });
  (old.specials || []).forEach(function(x) {
    (x.photos || []).forEach(function(p) {
      if (p && p.fileId && !sevKeep[p.fileId]) { try { DriveApp.getFileById(p.fileId).setTrashed(true); } catch(e) {} }
    });
  });
  // 被移除的照片／附件：Drive 檔案丟到垃圾桶
  (old.photos || []).forEach(function(p) {
    if (p && p.fileId && !photos.some(function(q){ return q.fileId === p.fileId; })) {
      try { DriveApp.getFileById(p.fileId).setTrashed(true); } catch(e) {}
    }
  });
  (old.attachments || []).forEach(function(a) {
    if (a && a.fileId && !atts.some(function(q){ return q.fileId === a.fileId; })) {
      try { DriveApp.getFileById(a.fileId).setTrashed(true); } catch(e) {}
    }
  });
  getSheet().getRange(MAIL_CFG_CELL).setValue(JSON.stringify(clean));
  _mailSchedCache = null;
  // 寄送時間有改 → 重建週報觸發器（Web App 以部署者身分執行，可以直接建）
  var trigErr = '';
  if (clean.sendDay !== mailSendDay_(old.sendDay) || clean.sendHour !== mailSendHour_(old.sendHour)) {
    try { installWeeklyTrigger_(mailSchedule_(clean)); Logger.log('週報觸發器改為每' + mailSchedule_(clean).zh); }
    catch(e) { trigErr = e.message; Logger.log('重建週報觸發器失敗：' + e.message); }
  }
  var out = getMailConfig_();
  if (trigErr) out.triggerError = trigErr;
  return out;
}
function markMailSent_(sentPhotos, range, sentIncidents, sentAttach, sentSpecials) {
  var cfg = readJsonCell_(MAIL_CFG_CELL) || {};
  // 特別事件：同事故通報，寄出後清掉並備份到 lastSentSpecials。
  // 照片留在原資料夾不封存——放進「已寄出」的話，「↩ 還原上次封存」會把它們當成現場照片搬回來
  var sevIds = (sentSpecials || []).map(function(x){ return x.id; });
  if (sevIds.length) {
    cfg.specials = (cfg.specials || []).filter(function(x){ return sevIds.indexOf(x.id) < 0; });
    // 被這次蓋掉的舊備份：沒人再用的照片丟垃圾桶
    var keep = {};
    sentSpecials.concat(cfg.specials).forEach(function(x) { (x.photos || []).forEach(function(p){ keep[p.fileId] = 1; }); });
    (cfg.lastSentSpecials || []).forEach(function(x) {
      (x.photos || []).forEach(function(p) { if (p && p.fileId && !keep[p.fileId]) { try { DriveApp.getFileById(p.fileId).setTrashed(true); } catch(e) {} } });
    });
    cfg.lastSentSpecials = sentSpecials;
    Logger.log('已清除 ' + sevIds.length + ' 筆特別事件（備份於 lastSentSpecials）');
  }
  // 事故通報：這次寄出的從待寄清單移除，備份一份到 lastSentIncidents（設定頁「↩ 還原上次寄出」用）
  var incIds = (sentIncidents || []).map(function(x){ return x.id; });
  if (incIds.length) {
    cfg.lastSentIncidents = sentIncidents;
    cfg.incidents = (cfg.incidents || []).filter(function(x){ return incIds.indexOf(x.id) < 0; });
    Logger.log('已清除 ' + incIds.length + ' 筆事故通報（備份於 lastSentIncidents）');
  }
  cfg.lastSentAt = new Date().toISOString();
  // 記下「這一封是哪一個報告期間」，自動排程才知道同一份是不是已經寄過了
  cfg.lastSentRange = range ? (range.fromIso + '~' + range.toIso) : '';
  var sentIds = (sentPhotos || []).map(function(p){ return p.fileId; });
  var attIds = (sentAttach || []).map(function(a){ return a.fileId; });
  if (sentIds.length || attIds.length) {
    // 封存：EHS-Weekly-Report/已寄出/2026-09-07~2026-09-13
    var sub = null;
    try {
      var root = getWeeklyFolder_();
      var it = root.getFoldersByName('已寄出');
      var archive = it.hasNext() ? it.next() : root.createFolder('已寄出');
      var name = range ? (range.fromIso + '~' + range.toIso) : cfg.lastSentAt.slice(0, 10);
      var it2 = archive.getFoldersByName(name);
      sub = it2.hasNext() ? it2.next() : archive.createFolder(name);
    } catch(e) { Logger.log('建立封存資料夾失敗：' + e.message); }
    // 照片標題／地點／日期一起存進封存資料夾，之後用 restoreArchivedPhotos 可原樣還原
    if (sentIds.length) try { if (sub) sub.createFile('photos.json', JSON.stringify(sentPhotos), MimeType.PLAIN_TEXT); } catch(e) { Logger.log('寫入 photos.json 失敗：' + e.message); }
    if (attIds.length) {
      try { if (sub) sub.createFile('attachments.json', JSON.stringify(sentAttach), MimeType.PLAIN_TEXT); } catch(e) { Logger.log('寫入 attachments.json 失敗：' + e.message); }
      attIds.forEach(function(id) { if (!sub) return; try { DriveApp.getFileById(id).moveTo(sub); } catch(e) { Logger.log('封存附件失敗 ' + id + '：' + e.message); } });
      cfg.attachments = (cfg.attachments || []).filter(function(a){ return attIds.indexOf(a.fileId) < 0; });
      Logger.log('已封存 ' + attIds.length + ' 個附件');
    }
    sentIds.forEach(function(id) {
      if (!sub) return;
      try { DriveApp.getFileById(id).moveTo(sub); } catch(e) { Logger.log('封存照片失敗 ' + id + '：' + e.message); }
    });
    cfg.photos = (cfg.photos || []).filter(function(p){ return sentIds.indexOf(p.fileId) < 0; });
    if (sentIds.length) Logger.log('已封存 ' + sentIds.length + ' 張照片' + (sub ? '到 ' + sub.getName() : ''));
  }
  getSheet().getRange(MAIL_CFG_CELL).setValue(JSON.stringify(cfg));
}
// 把「已寄出/<報告週>」的照片搬回 EHS-Weekly-Report 並加回待寄清單（uploadedAt = 現在 → 會進下一封週報）
// rangeName：'2026-09-07~2026-09-13'；空或 'latest' = 最近建立的封存資料夾
// captions：選填 [{title,location,date}]，依檔案建立時間順序對應；封存資料夾裡有 photos.json 時以它為準
function restoreArchivedPhotos_(rangeName, captions) {
  var root = getWeeklyFolder_();
  var it = root.getFoldersByName('已寄出');
  if (!it.hasNext()) throw new Error('沒有「已寄出」封存資料夾');
  var archive = it.next(), sub = null;
  if (!rangeName || rangeName === 'latest') {
    var fs = archive.getFolders();
    while (fs.hasNext()) { var f = fs.next(); if (!sub || f.getDateCreated() > sub.getDateCreated()) sub = f; }
  } else {
    var it2 = archive.getFoldersByName(rangeName);
    sub = it2.hasNext() ? it2.next() : null;
  }
  if (!sub) throw new Error('找不到封存資料夾：' + (rangeName || 'latest'));
  var meta = {}, mj = sub.getFilesByName('photos.json');
  if (mj.hasNext()) {
    try { (JSON.parse(mj.next().getBlob().getDataAsString()) || []).forEach(function(p){ if (p && p.fileId) meta[p.fileId] = p; }); }
    catch(e) { Logger.log('photos.json 讀取失敗：' + e.message); }
  }
  var files = [], fit = sub.getFiles();
  // 同資料夾裡的「其他附件」（attachments.json 有列）不是現場照片，就算是圖片也不搬
  var skip = {}, aj = sub.getFilesByName('attachments.json');
  if (aj.hasNext()) { try { (JSON.parse(aj.next().getBlob().getDataAsString()) || []).forEach(function(x){ if (x && x.fileId) skip[x.fileId] = true; }); } catch(e) {} }
  while (fit.hasNext()) { var fl = fit.next(); if (!skip[fl.getId()] && String(fl.getMimeType()).indexOf('image/') === 0) files.push(fl); }
  files.sort(function(a, b){ return a.getDateCreated() - b.getDateCreated(); });
  var cfg = readJsonCell_(MAIL_CFG_CELL) || {};
  cfg.photos = cfg.photos || [];
  var have = {}; cfg.photos.forEach(function(p){ if (p && p.fileId) have[p.fileId] = true; });
  var now = new Date().toISOString(), restored = [];
  files.forEach(function(fl, i) {
    var id = fl.getId();
    try { fl.moveTo(root); } catch(e) { Logger.log('搬回失敗 ' + id + '：' + e.message); return; }
    if (have[id]) return;
    var m = meta[id] || (captions && captions[i]) || {};
    var p = { fileId: id, url: bulImageUrl_(id), title: String(m.title || fl.getName().replace(/\.[^.]+$/, '')),
              location: String(m.location || ''), date: String(m.date || ''), uploadedAt: now,
              framed: (m.framed === undefined) ? true : !!m.framed };
    cfg.photos.push(p); restored.push(p);
  });
  getSheet().getRange(MAIL_CFG_CELL).setValue(JSON.stringify(cfg));
  Logger.log('已從「' + sub.getName() + '」還原 ' + restored.length + ' 張照片');
  return { ok: true, folder: sub.getName(), restored: restored.length, total: cfg.photos.length, photos: restored };
}

// ── Drive：週報資料夾 / 上傳 ──
function getWeeklyFolder_() {
  var parent = null;
  try { parent = DriveApp.getFolderById(VESSEL_ATTACH_ROOT_ID); } catch(e) { parent = null; }
  var it = parent ? parent.getFoldersByName(WEEKLY_FOLDER) : DriveApp.getFoldersByName(WEEKLY_FOLDER);
  if (it.hasNext()) return it.next();
  return parent ? parent.createFolder(WEEKLY_FOLDER) : DriveApp.createFolder(WEEKLY_FOLDER);
}
function saveDataUrlToWeekly_(fileName, dataUrl) {
  var parts = String(dataUrl || '').split(',');
  if (parts.length < 2) throw new Error('dataUrl 格式不正確');
  var mime = (parts[0].match(/:(.*?);/) || [])[1] || (/^att-/.test(fileName) ? 'application/octet-stream' : 'image/jpeg');
  var blob = Utilities.newBlob(Utilities.base64Decode(parts[1]), mime, fileName);
  var file = getWeeklyFolder_().createFile(blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch(e) {}
  return { fileId: file.getId(), url: bulImageUrl_(file.getId()), name: fileName, size: blob.getBytes().length };
}
function uploadWeeklyPhoto_(payload) {
  var name = payload.fileName || ('weekly-photo-' + Date.now() + '.jpg');
  var r = saveDataUrlToWeekly_(name, payload.dataUrl);
  r.uploadedAt = new Date().toISOString();
  return { ok: true, photo: r };
}
// 其他附件：檔名前面加時間戳（findWeeklyFile_ 靠檔名查），寄出時再改回原檔名
function uploadWeeklyAttach_(payload) {
  var name = payload.fileName || ('att-' + Date.now());
  var r = saveDataUrlToWeekly_(name, payload.dataUrl);
  r.url = 'https://drive.google.com/file/d/' + r.fileId + '/view';
  r.uploadedAt = new Date().toISOString();
  return { ok: true, photo: r };
}
function uploadKpiSummary_(payload) {
  var name = payload.fileName || ('KPI-summary-' + trkTodayStr_() + '.png');
  var r = saveDataUrlToWeekly_(name, payload.dataUrl);
  var old = readJsonCell_(KPI_CELL);
  if (old && old.fileId) { try { DriveApp.getFileById(old.fileId).setTrashed(true); } catch(e) {} }
  var kpi = { fileId: r.fileId, url: r.url, name: name, uploadedAt: new Date().toISOString(), source: payload.source || 'manual', size: r.size || 0 };
  getSheet().getRange(KPI_CELL).setValue(JSON.stringify(kpi));
  return { ok: true, kpi: kpi };
}
function removeKpiSummary_() {
  var old = readJsonCell_(KPI_CELL);
  if (old && old.fileId) { try { DriveApp.getFileById(old.fileId).setTrashed(true); } catch(e) {} }
  getSheet().getRange(KPI_CELL).setValue('');
  return { ok: true };
}
function findWeeklyFile_(name) {
  var files = getWeeklyFolder_().getFilesByName(name);
  if (!files.hasNext()) throw new Error('檔案還在上傳中');
  var f = files.next();
  try { f.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch(e) {}
  return { ok: true, fileId: f.getId(), url: bulImageUrl_(f.getId()), name: name };
}

// ── 日期工具（全部以台北時間為準） ──
function trkTodayStr_() { return Utilities.formatDate(new Date(), MAIL_TZ, 'yyyy-MM-dd'); }
function trkParse_(ymd) {
  var m = /^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/.exec(String(ymd || ''));
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
}
function trkFmt_(d, sep) { // d: UTC-midnight Date
  var p = function(n){ return (n < 10 ? '0' : '') + n; };
  return d.getUTCFullYear() + sep + p(d.getUTCMonth() + 1) + sep + p(d.getUTCDate());
}
function trkWeekdayZh_(ymd) {
  var d = trkParse_(ymd); if (!d) return '';
  return '週' + ['日','一','二','三','四','五','六'][d.getUTCDay()];
}
function trkDaysLeft_(deadline, today) {
  var a = trkParse_(deadline), b = trkParse_(today);
  if (!a || !b) return null;
  return Math.round((a - b) / 86400000);
}
// 報告期間：寄出日前一個完整的週一～週日。
// 以「今天往前推 N 天」所在的那一週為準，N = 寄送星期（週一=1、週二=2…），週一寄就是原本的「昨天」。
// 排程當天寄出 → 上週一～上週日；週五提醒 → 本週一～本週日（即下次排程要寄的那份）。
function reportRange_() {
  var base = trkParse_(trkTodayStr_());
  base = new Date(base.getTime() - mailSchedule_().day * 86400000);
  var dow = base.getUTCDay();                       // 0=日
  var mon = new Date(base.getTime() - ((dow + 6) % 7) * 86400000);
  var sun = new Date(mon.getTime() + 6 * 86400000);
  return { from: trkFmt_(mon, '/'), to: trkFmt_(sun, '/'), fromIso: trkFmt_(mon, '-'), toIso: trkFmt_(sun, '-'),
           label: trkFmt_(mon, '/') + '~' + trkFmt_(sun, '/') };
}
function trkEsc_(s) {
  return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
// 備註是前端 RTE 的 HTML → 轉成純文字行
function trkNoteLines_(raw) {
  if (!raw) return [];
  var s = String(raw), n = 0;
  s = s.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, function(_, inner) {
    n = 0;
    return inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, function(__, t) { n++; return n + '. ' + t.replace(/<[^>]+>/g, '') + '\n'; });
  });
  s = s.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, function(_, inner) {
    return inner.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, function(__, t) { return '• ' + t.replace(/<[^>]+>/g, '') + '\n'; });
  });
  s = s.replace(/<br[^>]*>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<\/div>/gi, '\n')
       .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
       .replace(/<[^>]+>/g, '');
  return s.split('\n').map(function(l){ return l.trim(); }).filter(Boolean);
}

// ── 自動翻譯（中→英），結果快取在 Translations 工作表，避免每週重翻 ──
var _trCache = null, _trNew = null;
function trHasCjk_(s) { return /[㐀-鿿]/.test(String(s || '')); }
function trLoad_() {
  if (_trCache) return;
  _trCache = {}; _trNew = [];
  try {
    var ss = SpreadsheetApp.openById(SHEET_ID);
    var sh = ss.getSheetByName(TRANSLATE_SHEET);
    if (!sh) { sh = ss.insertSheet(TRANSLATE_SHEET); sh.getRange(1, 1, 1, 3).setValues([['zh', 'en', 'updatedAt']]); return; }
    var last = sh.getLastRow();
    if (last < 2) return;
    sh.getRange(2, 1, last - 1, 2).getValues().forEach(function(r){ if (r[0] && !trCacheBad_(String(r[0]), String(r[1] || ''))) _trCache[String(r[0])] = String(r[1] || ''); });
  } catch(e) { Logger.log('翻譯快取讀取失敗：' + e.message); }
}
function trFlush_() {
  if (!_trNew || !_trNew.length) return;
  try {
    var sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(TRANSLATE_SHEET);
    if (sh) sh.getRange(sh.getLastRow() + 1, 1, _trNew.length, 3).setValues(_trNew);
  } catch(e) { Logger.log('翻譯快取寫入失敗：' + e.message); }
  _trNew = [];
}
// 固定用語：先換成英文再送翻譯，避免「通霄」被翻成 All night long
var TR_TERMS = [['通霄工區', 'TungHsiao Site'], ['通霄', 'TungHsiao'], ['台中工區', 'Taichung Site'], ['台中', 'Taichung'],
                ['天力工區', 'Tienli Site'], ['天力', 'Tienli'], ['海管', 'subsea pipeline'], ['環安衛', 'EHS']];
function trFixTerms_(s) { TR_TERMS.forEach(function(t){ s = s.split(t[0]).join(t[1]); }); return s; }
function trCacheBad_(zh, en) { // 快取裡舊的錯譯（地名沒照固定用語）就不採用
  for (var i = 0; i < TR_TERMS.length; i++) if (zh.indexOf(TR_TERMS[i][0]) >= 0 && en.indexOf(TR_TERMS[i][1]) < 0) return true;
  return false;
}
function tr_(zh) {
  zh = String(zh == null ? '' : zh).trim();
  if (!zh || !trHasCjk_(zh)) return '';
  trLoad_();
  if (_trCache[zh] != null) return _trCache[zh];
  var en = '';
  var pre = trFixTerms_(zh);
  if (!trHasCjk_(pre)) en = pre;   // 整句都是固定用語（例如「通霄工區」）
  else { try { en = String(LanguageApp.translate(pre, 'zh-TW', 'en') || '').trim(); } catch(e) { Logger.log('翻譯失敗：' + e.message); } }
  _trCache[zh] = en;
  if (en) _trNew.push([zh, en, new Date().toISOString()]);
  return en;
}

// ── 信件組件 ──
function trkP_(text, css) { return '<p style="margin:0;' + TRK_FONT + (css || '') + '">' + text + '</p>'; }
// 中文 + 下方英文小字
function trkZhEn_(zh, css, enCss, doTr) {
  var h = trkP_(trkEsc_(zh), css || '');
  var en = doTr ? tr_(zh) : '';
  if (en) h += trkP_(trkEsc_(en), 'font-size:11px;color:#8a97a8;margin-top:2px;line-height:1.45;' + (enCss || ''));
  return h;
}
function trkSpacer_(px) {
  return '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="' + px + '" bgcolor="#ffffff" style="background-color:#ffffff;height:' + px + 'px;font-size:1px;line-height:' + px + 'px;mso-line-height-rule:exactly;">&nbsp;</td></tr></table>';
}
function trkSectionTitle_(icon, zh, en, sub, color) {
  return trkSpacer_(51) + '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td bgcolor="#ffffff" style="background-color:#ffffff;border-left:5px solid ' + color + ';padding:2px 0 2px 14px;">' +
      trkP_(icon + ' ' + zh + ' <span style="color:' + color + ';' + TRK_FONT + '">' + en + '</span>', 'font-size:16px;font-weight:bold;color:#0f172a;letter-spacing:.3px;') +
      (sub ? trkP_(sub, 'font-size:11px;color:#64748b;margin-top:3px;') : '') +
    '</td></tr></table>';
}
// 卡片配色：主色 → 卡片淡底 / 圖示與狀態膠囊的淡底
var KPI_TINT = {
  '#ea580c': { card: '#fffaf6', soft: '#ffe6d3' },
  '#dc2626': { card: '#fff8f8', soft: '#fee2e2' },
  '#16a34a': { card: '#f7fdf9', soft: '#dcfce7' },
  '#d97706': { card: '#fffcf5', soft: '#fdeccd' },
  '#0369a1': { card: '#f6faff', soft: '#dbeafe' }
};
function trkKpiCard_(num, zh, en, color, subZh, subEn, unit, pos, icon, okColor) {
  var pad = pos === 'first' ? '0 6px 0 0' : pos === 'last' ? '0 0 0 6px' : '0 6px';
  var ok = /^✓/.test(subZh);
  var accent = ok && okColor ? okColor : color;        // 狀態良好時圖示與膠囊用綠色
  var t = KPI_TINT[color] || { card: '#ffffff', soft: '#f1f5f9' };
  var ta = KPI_TINT[accent] || t;
  return '<td class="stat" width="25%" valign="top" style="padding:' + pad + ';">' +
    '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td bgcolor="' + t.card + '" style="background-color:' + t.card + ';border:1px solid #e2e8f0;padding:14px 12px 12px;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td valign="top">' +
          trkP_(zh, 'font-size:12px;font-weight:bold;color:#0f172a;letter-spacing:.2px;white-space:nowrap;') +
          trkP_(en, 'font-size:8.5px;color:#8a97a8;margin-top:3px;letter-spacing:1px;text-transform:uppercase;line-height:1.4;') +
        '</td>' +
        '<td width="34" valign="top" align="right" style="padding-left:4px;">' +
          '<table cellpadding="0" cellspacing="0" border="0" align="right"><tr><td bgcolor="' + ta.soft + '" width="34" height="34" align="center" valign="middle" style="background-color:' + ta.soft + ';width:34px;height:34px;font-size:17px;line-height:34px;text-align:center;">' + icon + '</td></tr></table>' +
        '</td>' +
      '</tr></table>' +
      trkP_('<span style="font-size:42px;font-weight:bold;line-height:1;color:' + color + ';' + TRK_FONT + '">' + num + '</span>' +
            '<span style="font-size:13px;color:#64748b;padding-left:6px;' + TRK_FONT + '">' + unit + '</span>', 'margin-top:16px;line-height:1;white-space:nowrap;') +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px;"><tr><td style="border-top:1px solid #e2e8f0;padding-top:12px;">' +
        '<table cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="' + ta.soft + '" style="background-color:' + ta.soft + ';padding:5px 10px;">' +
          trkP_(subZh, 'font-size:11px;font-weight:bold;color:' + accent + ';white-space:nowrap;') +
        '</td></tr></table>' +
        trkP_(subEn, 'font-size:10px;color:#64748b;margin-top:6px;') +
      '</td></tr></table>' +
    '</td></tr></table></td>';
}
// 橫式卡片（一列兩張用）：標題＋圖示在上，大數字在左、狀態膠囊在右
function trkKpiWide_(num, zh, en, color, subZh, subEn, unit, pos, icon, okColor) {
  var pad = pos === 'first' ? '0 6px 0 0' : '0 0 0 6px';
  var ok = /^✓/.test(subZh);
  var accent = ok && okColor ? okColor : color;
  var t = KPI_TINT[color] || { card: '#ffffff', soft: '#f1f5f9' };
  var ta = KPI_TINT[accent] || t;
  return '<td class="stat" width="50%" valign="top" style="padding:' + pad + ';">' +
    '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td bgcolor="' + t.card + '" style="background-color:' + t.card + ';border:1px solid #e2e8f0;border-left:4px solid ' + color + ';padding:14px 14px 14px;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td valign="top">' +
          trkP_(zh, 'font-size:12px;font-weight:bold;color:#0f172a;letter-spacing:.2px;white-space:nowrap;') +
          trkP_(en, 'font-size:8.5px;color:#8a97a8;margin-top:3px;letter-spacing:1px;text-transform:uppercase;line-height:1.4;') +
        '</td>' +
        '<td width="30" valign="top" align="right" style="padding-left:4px;">' +
          '<table cellpadding="0" cellspacing="0" border="0" align="right"><tr><td bgcolor="' + ta.soft + '" width="30" height="30" align="center" valign="middle" style="background-color:' + ta.soft + ';width:30px;height:30px;font-size:15px;line-height:30px;text-align:center;">' + icon + '</td></tr></table>' +
        '</td>' +
      '</tr></table>' +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;"><tr>' +
        '<td valign="bottom" style="white-space:nowrap;">' +
          trkP_('<span style="font-size:40px;font-weight:bold;line-height:1;color:' + color + ';' + TRK_FONT + '">' + num + '</span>' +
                '<span style="font-size:13px;color:#64748b;padding-left:6px;' + TRK_FONT + '">' + unit + '</span>', 'line-height:1;white-space:nowrap;') +
        '</td>' +
        '<td valign="bottom" align="right" style="padding-left:8px;">' +
          '<table cellpadding="0" cellspacing="0" border="0" align="right"><tr><td bgcolor="' + ta.soft + '" style="background-color:' + ta.soft + ';padding:5px 10px;">' +
            trkP_(subZh, 'font-size:11px;font-weight:bold;color:' + accent + ';white-space:nowrap;') +
          '</td></tr></table>' +
          trkP_(subEn, 'font-size:10px;color:#64748b;margin-top:6px;text-align:right;clear:both;') +
        '</td>' +
      '</tr></table>' +
    '</td></tr></table></td>';
}
// ncrCards：改善單 2 張橫式卡（一列）；trkCards：待辦事項 4 張直式卡（一列）
function trkKpiStrip_(range, ncrCards, trkCards) {
  var eyebrow = function(zh, en, color) {
    return '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="border-bottom:3px solid ' + color + ';padding:0 2px 6px;">' +
      trkP_(zh + ' <span style="font-weight:normal;color:#64748b;font-size:10px;letter-spacing:.8px;' + TRK_FONT + '">' + en + '</span>', 'font-size:13px;font-weight:bold;color:' + color + ';letter-spacing:.5px;white-space:nowrap;') +
      '</td></tr></table>';
  };
  var h = trkSpacer_(45) + '<table width="100%" cellpadding="0" cellspacing="0" border="0">';
  h += '<tr><td style="padding:0 0 12px;border-bottom:1px solid #e2e8f0;">' +
       '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
       '<td valign="middle">' + trkP_('WEEKLY SUMMARY', 'font-size:20px;font-weight:bold;color:#0b1f33;letter-spacing:1.5px;') +
                                trkP_('本週摘要', 'font-size:11px;color:#64748b;margin-top:2px;letter-spacing:2px;') + '</td>' +
       '<td valign="middle" align="right">' +
         '<table cellpadding="0" cellspacing="0" border="0" align="right"><tr><td bgcolor="#f1f5f9" style="background-color:#f1f5f9;border:1px solid #e2e8f0;padding:6px 12px;">' +
           trkP_('📅&nbsp; ' + range.from + ' ~ ' + range.to, 'font-size:12px;font-weight:bold;color:#0b1f33;white-space:nowrap;') +
         '</td></tr></table></td>' +
       '</tr></table></td></tr>';
  h += '<tr><td style="padding:16px 0 0;">' + eyebrow('改善單', 'NCR / WM', '#ea580c') + '</td></tr>';
  h += '<tr><td style="padding:10px 0 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' + ncrCards.join('') + '</tr></table></td></tr>';
  h += '<tr><td style="padding:20px 0 0;">' + eyebrow('待辦事項', 'TRACKER ITEMS', '#0e7490') + '</td></tr>';
  h += '<tr><td style="padding:10px 0 0;"><table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' + trkCards.join('') + '</tr></table></td></tr>';
  return h + '</table>';
}
function trkDaysLabel_(d) {
  if (d == null) return '—';
  if (d < 0)  return '逾期 ' + Math.abs(d) + ' 天';
  if (d === 0) return '今天';
  if (d === 1) return '明天';
  return d + ' 天';
}
function trkDaysLabelEn_(d) {
  if (d == null) return '';
  if (d < 0)  return Math.abs(d) + 'd overdue';
  if (d === 0) return 'today';
  if (d === 1) return 'tomorrow';
  return d + ' days';
}
function trkSubHead_(text, color) {
  return trkP_(text, 'font-size:13px;font-weight:bold;color:' + color + ';margin-top:14px;');
}
function trkEmptyNote_(zh, en) {
  return '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:10px;"><tr>' +
    '<td bgcolor="#f8fafc" style="background-color:#f8fafc;border:1px dashed #cbd5e1;padding:12px 14px;">' +
    trkP_(zh, 'font-size:12px;color:#64748b;') + (en ? trkP_(en, 'font-size:11px;color:#94a3b8;margin-top:2px;') : '') + '</td></tr></table>';
}
// 使用者在設定頁編輯的開頭文字（RTE HTML）→ 幫每個區塊標籤補上字型
function trkIntroHtml_(html) {
  var s = String(html || '').trim();
  if (!s) return '';
  var base = 'margin:0 0 10px;' + TRK_FONT + 'font-size:14px;color:#1e293b;line-height:1.75;';
  s = s.replace(/<(p|div)(\s[^>]*)?>/gi, function(_, tag, attrs) {
    attrs = attrs || '';
    if (/style=/i.test(attrs)) return '<' + tag + attrs.replace(/style="/i, 'style="' + base) + '>';
    return '<' + tag + attrs + ' style="' + base + '">';
  });
  s = s.replace(/<(li)(\s[^>]*)?>/gi, function(_, tag, attrs) { return '<li' + (attrs || '') + ' style="' + TRK_FONT + 'font-size:14px;color:#1e293b;line-height:1.7;">'; });
  s = s.replace(/<(ul|ol)(\s[^>]*)?>/gi, function(_, tag, attrs) { return '<' + tag + (attrs || '') + ' style="margin:0 0 10px;padding-left:22px;">'; });
  // 純文字（沒有任何區塊標籤）→ 包成 p，換行保留
  if (!/<(p|div|li|table)\b/i.test(s)) s = '<p style="' + base + '">' + s.replace(/\n/g, '<br>') + '</p>';
  return s;
}

// ── 事故通報（週報 KPI 卡片下方，淺紅底） ──
var INC_TYPES = {
  nearmiss: { label: 'Near Miss', zh: '虛驚事件', color: '#b45309', bg: '#fef3c7' },
  event:    { label: 'Event',     zh: '事件',     color: '#c2410c', bg: '#ffedd5' },
  cat1:     { label: 'Category 1', zh: '最嚴重', color: '#ffffff', bg: '#991b1b', bd: '#7f1d1d' },   // Category 1 最嚴重，往下遞減
  cat2:     { label: 'Category 2', zh: '', color: '#991b1b', bg: '#fecaca' },
  cat3:     { label: 'Category 3', zh: '', color: '#b91c1c', bg: '#fee2e2' },
  cat4:     { label: 'Category 4', zh: '', color: '#c2410c', bg: '#ffedd5' },
  cat5:     { label: 'Category 5', zh: '', color: '#a16207', bg: '#fef9c3' }
};
var INC_STATUS = {
  todo:  { zh: '未開始', en: 'Not started', color: '#475569', bg: '#f1f5f9' },
  doing: { zh: '進行中', en: 'In progress', color: '#b45309', bg: '#fef3c7' },
  done:  { zh: '已完成', en: 'Completed',   color: '#15803d', bg: '#dcfce7' }
};
function cleanIncidents_(list) {
  var str = function(v, max) { return String(v == null ? '' : v).trim().slice(0, max); };
  return (Array.isArray(list) ? list : []).map(function(x, i) {
    x = x || {};
    return {
      id:         str(x.id, 40) || ('inc' + Date.now().toString(36) + i),
      type:       INC_TYPES[x.type] ? x.type : 'nearmiss',
      at:         str(x.at, 16),
      location:   str(x.location, 200),
      contractor: str(x.contractor, 200),
      desc:       str(x.desc, 4000),
      action:     str(x.action, 4000),
      tracks:     (Array.isArray(x.tracks) ? x.tracks : []).map(function(t) {
        t = t || {};
        return { item: str(t.item, 500), owner: str(t.owner, 100), due: str(t.due, 10), status: INC_STATUS[t.status] ? t.status : 'todo' };
      }).filter(function(t){ return t.item || t.owner || t.due; })
    };
  });
}
// 多行文字：每行中文 + 下方英文小字
function trkIncLines_(text, doTr) {
  var h = '';
  String(text || '').split(/\n+/).forEach(function(l) {
    l = l.trim(); if (!l) return;
    h += trkZhEn_(l, 'font-size:13px;color:#1e293b;line-height:1.6;margin-top:2px;', 'font-size:11px;', doTr);
  });
  return h || trkP_('—', 'font-size:13px;color:#94a3b8;');
}
function trkIncidentsHtml_(list, today, doTr) {
  var red = '#dc2626';
  var h = trkSpacer_(28) + '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td bgcolor="#fef2f2" style="background-color:#fef2f2;border:1px solid #fecaca;border-left:5px solid ' + red + ';padding:16px 18px 6px;' + TRK_FONT + '">';
  h += trkP_('🚨 事故通報 <span style="color:' + red + ';' + TRK_FONT + '">Incident Report</span>', 'font-size:16px;font-weight:bold;color:#7f1d1d;letter-spacing:.3px;') +
       trkP_('本期共 ' + list.length + ' 筆 · ' + list.length + ' incident(s) this period', 'font-size:11px;color:#991b1b;margin-top:3px;');
  var LBL = 'font-size:10px;font-weight:bold;color:#991b1b;letter-spacing:1px;';
  list.forEach(function(x, i) {
    var ty = INC_TYPES[x.type] || INC_TYPES.nearmiss;
    var when = '—';
    if (x.at) { var d = x.at.slice(0, 10); when = d + (x.at.length > 10 ? ' ' + x.at.slice(11, 16) : '') + '（' + trkWeekdayZh_(d) + '）'; }
    var loc = x.location ? trkEsc_(x.location) + (doTr && tr_(x.location) ? ' <span style="color:#8a97a8;font-size:11px;' + TRK_FONT + '">' + trkEsc_(tr_(x.location)) + '</span>' : '') : '—';
    var con = x.contractor ? trkEsc_(x.contractor) + (doTr && tr_(x.contractor) ? ' <span style="color:#8a97a8;font-size:11px;' + TRK_FONT + '">' + trkEsc_(tr_(x.contractor)) + '</span>' : '') : '—';
    var cell = function(lbl, val, w) {
      return '<td width="' + w + '" valign="top" style="padding:0 10px 0 0;' + TRK_FONT + '">' + trkP_(lbl, LBL) + trkP_(val, 'font-size:13px;color:#1e293b;margin-top:3px;') + '</td>';
    };
    h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 10px;"><tr>' +
      '<td bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid #fecaca;padding:14px 16px;' + TRK_FONT + '">';
    // 標題列：#序號 + 類型膠囊
    h += '<table cellpadding="0" cellspacing="0" border="0"><tr>' +
      '<td style="padding:0 10px 0 0;' + TRK_FONT + '">' + trkP_('#' + (i + 1), 'font-size:15px;font-weight:bold;color:#7f1d1d;') + '</td>' +
      '<td bgcolor="' + ty.bg + '" style="background-color:' + ty.bg + ';border:1px solid ' + (ty.bd || ty.color) + ';padding:3px 10px;' + TRK_FONT + '">' +
        trkP_(ty.label + (ty.zh ? ' · ' + ty.zh : ''), 'font-size:12px;font-weight:bold;color:' + ty.color + ';white-space:nowrap;') + '</td></tr></table>';
    // 時間／地點／包商
    h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;table-layout:fixed;"><tr>' +
      cell('時間 TIME', trkEsc_(when), '30%') + cell('地點 LOCATION', loc, '35%') + cell('包商 CONTRACTOR', con, '35%') + '</tr></table>';
    // 經過／處理措施
    h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;"><tr><td style="border-top:1px dashed #fecaca;padding:10px 0 0;' + TRK_FONT + '">' +
      trkP_('事故發生經過 WHAT HAPPENED', LBL) + trkIncLines_(x.desc, doTr) + '</td></tr>' +
      '<tr><td style="padding:12px 0 0;' + TRK_FONT + '">' + trkP_('後續處理措施 ACTIONS TAKEN', LBL) + trkIncLines_(x.action, doTr) + '</td></tr></table>';
    // 追蹤事項
    if (x.tracks.length) {
      var TH = 'padding:7px 9px;background-color:#7f1d1d;color:#ffffff;font-size:11px;font-weight:bold;letter-spacing:.5px;' + TRK_FONT;
      h += trkP_('追蹤事項 FOLLOW-UP ACTIONS', LBL + 'margin-top:14px;');
      h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;border:1px solid #fecaca;margin-top:6px;">' +
        '<tr bgcolor="#7f1d1d"><td bgcolor="#7f1d1d" width="48%" style="' + TH + '">事項 Item</td><td bgcolor="#7f1d1d" width="16%" style="' + TH + '">負責人 Owner</td>' +
        '<td bgcolor="#7f1d1d" width="18%" style="' + TH + '">期限 Due</td><td bgcolor="#7f1d1d" width="18%" style="' + TH + '">狀態 Status</td></tr>';
      x.tracks.forEach(function(t, j) {
        var bg = j % 2 === 0 ? '#ffffff' : '#fff7f7';
        var st = INC_STATUS[t.status] || INC_STATUS.todo;
        var dl = t.status === 'done' ? null : trkDaysLeft_(t.due, today);
        var dueColor = dl != null && dl < 0 ? '#b91c1c' : '#334155';
        var TD = 'padding:8px 9px;border-top:1px solid #fde2e2;font-size:12px;color:#1e293b;vertical-align:top;word-wrap:break-word;background-color:' + bg + ';' + TRK_FONT;
        h += '<tr bgcolor="' + bg + '">' +
          '<td bgcolor="' + bg + '" style="' + TD + '">' + trkZhEn_(t.item || '—', 'font-size:13px;color:#0f172a;', '', doTr) + '</td>' +
          '<td bgcolor="' + bg + '" style="' + TD + '">' + trkEsc_(t.owner || '—') + '</td>' +
          '<td bgcolor="' + bg + '" style="' + TD + '">' + trkP_(trkEsc_(t.due || '—'), 'font-size:12px;font-weight:bold;color:' + dueColor + ';') +
            (dl != null && dl < 0 ? trkP_('逾期 ' + (-dl) + ' 天 · Overdue', 'font-size:10px;color:#b91c1c;margin-top:2px;') : '') + '</td>' +
          '<td bgcolor="' + bg + '" style="' + TD + '"><table cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="' + st.bg + '" style="background-color:' + st.bg + ';padding:3px 8px;' + TRK_FONT + '">' +
            trkP_(st.zh, 'font-size:12px;font-weight:bold;color:' + st.color + ';white-space:nowrap;') + trkP_(st.en, 'font-size:10px;color:' + st.color + ';white-space:nowrap;') + '</td></tr></table></td></tr>';
      });
      h += '</table>';
    }
    h += '</td></tr></table>';
  });
  return h + '</td></tr></table>';
}

// ── 特別事件（得獎、表揚、重要訪視…；事故通報下方，金色底；有填才出現） ──
var SEV_MAX_PHOTOS = 4;
function cleanSpecials_(list) {
  var str = function(v, max) { return String(v == null ? '' : v).trim().slice(0, max); };
  return (Array.isArray(list) ? list : []).map(function(x, i) {
    x = x || {};
    return {
      id:       str(x.id, 40) || ('sev' + Date.now().toString(36) + i),
      title:    str(x.title, 200),
      date:     str(x.date, 10),
      location: str(x.location, 200),
      desc:     str(x.desc, 4000),
      photos:   (Array.isArray(x.photos) ? x.photos : []).map(function(p) {
        p = p || {}; return { fileId: str(p.fileId, 100), url: str(p.url, 500) };
      }).filter(function(p){ return p.fileId; }).slice(0, SEV_MAX_PHOTOS)
    };
  }).filter(function(x){ return x.title || x.desc || x.photos.length; });
}
// 照片 cid：sev<事件序>_<照片序>
function trkSpecialsHtml_(list, doTr) {
  var gold = '#b45309';
  var h = trkSpacer_(28) + '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
    '<td bgcolor="#fffbeb" style="background-color:#fffbeb;border:1px solid #fde68a;border-left:5px solid #d97706;padding:16px 18px 6px;' + TRK_FONT + '">';
  h += trkP_('🏆 特別事件 <span style="color:' + gold + ';' + TRK_FONT + '">Special Event</span>', 'font-size:16px;font-weight:bold;color:#78350f;letter-spacing:.3px;');
  var LBL = 'font-size:10px;font-weight:bold;color:' + gold + ';letter-spacing:1px;';
  list.forEach(function(x, i) {
    h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 10px;"><tr>' +
      '<td bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid #fde68a;padding:14px 16px;' + TRK_FONT + '">';
    h += trkZhEn_(x.title || '特別事件', 'font-size:16px;font-weight:bold;color:#78350f;', 'font-size:12px;', doTr);
    var meta = [];
    if (x.date) meta.push('🗓 ' + trkEsc_(x.date) + '（' + trkWeekdayZh_(x.date) + '）');
    if (x.location) meta.push('📍 ' + trkEsc_(x.location) + (doTr && tr_(x.location) ? ' <span style="color:#8a97a8;' + TRK_FONT + '">' + trkEsc_(tr_(x.location)) + '</span>' : ''));
    if (meta.length) h += trkP_(meta.join('　·　'), 'font-size:12px;color:#92400e;margin-top:6px;');
    if (x.desc) {
      h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:10px;"><tr><td style="border-top:1px dashed #fde68a;padding:10px 0 0;' + TRK_FONT + '">' +
        trkP_('說明 DETAILS', LBL) + trkIncLines_(x.desc, doTr) + '</td></tr></table>';
    }
    if (x.photos.length) {
      h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;">';
      for (var k = 0; k < x.photos.length; k += 2) {
        h += '<tr>';
        [k, k + 1].forEach(function(n, j) {
          h += '<td class="stat" width="50%" valign="top" style="padding:0 ' + (j ? '0 10px 5px' : '5px 10px 0') + ';">' +
            (x.photos[n] ? '<img src="cid:sev' + i + '_' + n + '" width="290" height="163" alt="" style="width:100%;max-width:290px;height:auto;display:block;border:1px solid #fde68a;">' : '&nbsp;') + '</td>';
        });
        h += '</tr>';
      }
      h += '</table>';
    }
    h += '</td></tr></table>';
  });
  return h + '</td></tr></table>';
}

// ── 追蹤事項表格（rows 已排序） ──
function trkTaskTable_(rows, today, doTr) {
  if (!rows.length) return '';
  var TH = 'padding:9px 10px;background-color:#0b1f33;color:#ffffff;font-size:11px;font-weight:bold;letter-spacing:1px;' + TRK_FONT;
  var priLabel = { high: '高', mid: '中', low: '低' };
  var priEn    = { high: 'High', mid: 'Mid', low: 'Low' };
  var priColor = { high: '#dc2626', mid: '#d97706', low: '#16a34a' };
  var h = '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;border:1px solid #d8dee6;margin-top:10px;">';
  h += '<tr bgcolor="#0b1f33">' +
       '<td bgcolor="#0b1f33" width="11%" style="' + TH + '">優先</td>' +
       '<td bgcolor="#0b1f33" width="53%" style="' + TH + '">事項 Item</td>' +
       '<td bgcolor="#0b1f33" width="14%" style="' + TH + '">負責人</td>' +
       '<td bgcolor="#0b1f33" width="22%" style="' + TH + '">期限 Due</td></tr>';
  rows.forEach(function(t, i) {
    var bg = i % 2 === 0 ? '#ffffff' : '#f6f8fa';
    var pri = t.priority || 'mid';
    var d = trkDaysLeft_(t.deadline, today);
    var dlColor = d == null ? '#334155' : d < 0 ? '#b91c1c' : d <= 1 ? '#b45309' : d <= 6 ? '#0369a1' : '#334155';
    var dlBg    = d == null ? bg       : d < 0 ? '#fef2f2' : d <= 1 ? '#fffbeb' : bg;
    var persons = String(t.person || '').split(',').map(function(p){ return p.trim(); }).filter(Boolean).join('、');
    var notes = trkNoteLines_(t.note);
    var TD = 'padding:9px 10px;border-top:1px solid #e5e9ef;font-size:13px;color:#1e293b;vertical-align:top;word-wrap:break-word;' + TRK_FONT;
    var noteHtml = '';
    notes.forEach(function(l) {
      noteHtml += trkP_(trkEsc_(l), 'font-size:11px;color:#64748b;margin-top:3px;line-height:1.5;');
      var en = doTr ? tr_(l) : '';
      if (en) noteHtml += trkP_(trkEsc_(en), 'font-size:10px;color:#a3aec0;line-height:1.4;');
    });
    h += '<tr bgcolor="' + bg + '">';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' +
           trkP_('<span style="color:' + priColor[pri] + ';' + TRK_FONT + '">●</span> ' + priLabel[pri], 'font-size:12px;font-weight:bold;color:' + priColor[pri] + ';') +
           trkP_(priEn[pri] + ' · #' + (i + 1), 'font-size:10px;color:#94a3b8;margin-top:2px;') + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' +
           trkZhEn_(t.name, 'font-size:13px;font-weight:bold;color:#0f172a;', '', doTr) + noteHtml + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';font-size:12px;">' + trkEsc_(persons || '—') + '</td>';
    h += '<td bgcolor="' + dlBg + '" style="' + TD + 'background-color:' + dlBg + ';">' +
           trkP_(trkEsc_(t.deadline || '—'), 'font-size:12px;font-weight:bold;color:' + dlColor + ';') +
           trkP_(trkDaysLabel_(d) + '<br><span style="font-weight:normal;color:#94a3b8;' + TRK_FONT + '">' + trkDaysLabelEn_(d) + '</span>', 'font-size:11px;font-weight:bold;color:' + dlColor + ';margin-top:2px;line-height:1.4;') + '</td>';
    h += '</tr>';
  });
  return h + '</table>';
}

// ── 本報告期間內完成的追蹤事項（打勾時前端寫入 doneAt） ──
function trkDoneTable_(rows, doTr) {
  if (!rows.length) return '';
  var TH = 'padding:9px 10px;background-color:#14532d;color:#ffffff;font-size:11px;font-weight:bold;letter-spacing:1px;' + TRK_FONT;
  var priLabel = { high: '高', mid: '中', low: '低' };
  var priEn    = { high: 'High', mid: 'Mid', low: 'Low' };
  var priColor = { high: '#dc2626', mid: '#d97706', low: '#16a34a' };
  var h = '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;border:1px solid #cfe3d6;margin-top:10px;">';
  h += '<tr bgcolor="#14532d">' +
       '<td bgcolor="#14532d" width="11%" style="' + TH + '">優先</td>' +
       '<td bgcolor="#14532d" width="53%" style="' + TH + '">事項 Item</td>' +
       '<td bgcolor="#14532d" width="14%" style="' + TH + '">負責人</td>' +
       '<td bgcolor="#14532d" width="22%" style="' + TH + '">完成日 Done</td></tr>';
  rows.forEach(function(t, i) {
    var bg = i % 2 === 0 ? '#ffffff' : '#f4faf6';
    var pri = t.priority || 'mid';
    var persons = String(t.person || '').split(',').map(function(p){ return p.trim(); }).filter(Boolean).join('、');
    var notes = trkNoteLines_(t.note);
    var TD = 'padding:9px 10px;border-top:1px solid #e0eee6;font-size:13px;color:#1e293b;vertical-align:top;word-wrap:break-word;' + TRK_FONT;
    var noteHtml = '';
    notes.forEach(function(l) {
      noteHtml += trkP_(trkEsc_(l), 'font-size:11px;color:#64748b;margin-top:3px;line-height:1.5;');
      var en = doTr ? tr_(l) : '';
      if (en) noteHtml += trkP_(trkEsc_(en), 'font-size:10px;color:#a3aec0;line-height:1.4;');
    });
    var late = trkDaysLeft_(t.deadline, t.doneAt); // 完成日 - 期限：負數代表逾期完成
    var lateZh = late == null ? '' : late < 0 ? '逾期 ' + Math.abs(late) + ' 天完成' : late === 0 ? '當天完成' : '提前 ' + late + ' 天完成';
    var lateEn = late == null ? '' : late < 0 ? Math.abs(late) + 'd late' : late === 0 ? 'on time' : late + 'd early';
    var lateColor = late != null && late < 0 ? '#b45309' : '#15803d';
    h += '<tr bgcolor="' + bg + '">';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' +
           trkP_('<span style="color:' + priColor[pri] + ';' + TRK_FONT + '">●</span> ' + priLabel[pri], 'font-size:12px;font-weight:bold;color:' + priColor[pri] + ';') +
           trkP_(priEn[pri] + ' · #' + (i + 1), 'font-size:10px;color:#94a3b8;margin-top:2px;') + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' +
           trkZhEn_(t.name, 'font-size:13px;font-weight:bold;color:#0f172a;text-decoration:none;', '', doTr) + noteHtml + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';font-size:12px;">' + trkEsc_(persons || '—') + '</td>';
    h += '<td bgcolor="#f0fdf4" style="' + TD + 'background-color:#f0fdf4;">' +
           trkP_('✅ ' + trkEsc_(t.doneAt || ''), 'font-size:12px;font-weight:bold;color:#15803d;') +
           (lateZh ? trkP_(lateZh + '<br><span style="font-weight:normal;color:#94a3b8;' + TRK_FONT + '">' + lateEn + '</span>', 'font-size:11px;font-weight:bold;color:' + lateColor + ';margin-top:2px;line-height:1.4;') : '') +
           trkP_('原期限 ' + trkEsc_(t.deadline || '—'), 'font-size:10px;color:#94a3b8;margin-top:3px;') + '</td>';
    h += '</tr>';
  });
  return h + '</table>';
}

// ── 改善單：從改善單系統 GAS 抓「全部紀錄」，同前端公告欄的算法（未結案 + 期限在 days 天內或已逾期） ──
// range（可省略）：{fromIso, toIso}，有給就另外算「報告期間內結案」件數（以回覆日 submitDate 判斷）
function getNcrOpenFromGas_(days, range) {
  var resp = UrlFetchApp.fetch(NCR_GAS_URL + '?action=index&_=' + Date.now(), { muteHttpExceptions: true, followRedirects: true });
  if (resp.getResponseCode() !== 200) throw new Error('改善單 GAS 回應 HTTP ' + resp.getResponseCode());
  var data = JSON.parse(resp.getContentText());
  if (!data || !Array.isArray(data.records)) throw new Error(data && data.error ? data.error : '改善單資料格式不符');
  var today = trkTodayStr_();
  var list = data.records.filter(function(r) {
    return r && r.status !== 'Closed' && r.deadline && r.deadline !== '-';
  }).map(function(r) {
    var defs = (r.defects && r.defects.length) ? r.defects : [{ description: r.description || '' }];
    var desc = defs.map(function(d){ return String(d.description || '').trim(); }).filter(Boolean).join('；');
    return {
      type: r.type || '', number: r.number || '', date: r.date || '', deadline: r.deadline || '',
      status: r.status || '', unit: r.unit || '', issuer: r.issuer || '', area: r.area || '',
      daysLeft: trkDaysLeft_(r.deadline, today), driveFolderUrl: r.driveFolderUrl || '', description: desc
    };
  }).filter(function(r){ return r.daysLeft != null && r.daysLeft <= days; });
  list.sort(function(a, b){ return a.daysLeft - b.daysLeft; });
  var open = data.records.filter(function(r){ return r && r.status !== 'Closed'; }).length;
  var closedInRange = range ? data.records.filter(function(r){
    var d = r && r.status === 'Closed' ? String(r.submitDate || '').slice(0, 10) : '';
    return d && d >= range.fromIso && d <= range.toIso;
  }).length : 0;
  return { ok: true, records: list, total: data.records.length, open: open, closed: data.records.length - open, closedInRange: closedInRange };
}
function trkNcrTable_(rows, doTr) {
  if (!rows.length) return '';
  var TH = 'padding:9px 10px;background-color:#7c2d12;color:#ffffff;font-size:11px;font-weight:bold;letter-spacing:1px;' + TRK_FONT;
  var h = '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;table-layout:fixed;border:1px solid #d8dee6;margin-top:10px;">';
  h += '<tr bgcolor="#7c2d12">' +
       '<td bgcolor="#7c2d12" width="16%" style="' + TH + '">編號 No.</td>' +
       '<td bgcolor="#7c2d12" width="49%" style="' + TH + '">缺失改善內容 Description</td>' +
       '<td bgcolor="#7c2d12" width="18%" style="' + TH + '">關單期限 Due</td>' +
       '<td bgcolor="#7c2d12" width="17%" style="' + TH + '">單位／開單人</td></tr>';
  rows.forEach(function(r, i) {
    var bg = i % 2 === 0 ? '#ffffff' : '#f6f8fa';
    var d = r.daysLeft;
    var dlColor = d < 0 ? '#b91c1c' : d <= 1 ? '#b45309' : '#334155';
    var dlBg    = d < 0 ? '#fef2f2' : d <= 1 ? '#fffbeb' : bg;
    var typeColor = r.type === 'NCR' ? '#b45309' : r.type === 'WM' ? '#1d4ed8' : '#b91c1c';
    var TD = 'padding:9px 10px;border-top:1px solid #e5e9ef;font-size:13px;color:#1e293b;vertical-align:top;word-wrap:break-word;' + TRK_FONT;
    h += '<tr bgcolor="' + bg + '">';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' +
           trkP_(trkEsc_(r.type || '—'), 'font-size:10px;font-weight:bold;color:' + typeColor + ';letter-spacing:1px;') +
           trkP_(trkEsc_(r.number || '—'), 'font-size:12px;font-weight:bold;color:#0f172a;margin-top:2px;') +
           (r.area ? trkP_('📍 ' + trkEsc_(String(r.area).replace(/&/g, '、')), 'font-size:11px;color:#64748b;margin-top:4px;line-height:1.4;') : '') + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' + trkZhEn_(r.description || '—', 'font-size:13px;color:#1e293b;', '', doTr) + '</td>';
    h += '<td bgcolor="' + dlBg + '" style="' + TD + 'background-color:' + dlBg + ';">' +
           trkP_(trkEsc_(r.deadline || '—'), 'font-size:12px;font-weight:bold;color:' + dlColor + ';') +
           trkP_(trkDaysLabel_(d) + '<br><span style="font-weight:normal;color:#94a3b8;' + TRK_FONT + '">' + trkDaysLabelEn_(d) + '</span>', 'font-size:11px;font-weight:bold;color:' + dlColor + ';margin-top:2px;line-height:1.4;') + '</td>';
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';font-size:12px;">' +
           trkZhEn_(r.unit || '—', 'font-size:12px;color:#1e293b;', '', doTr) +
           trkP_(trkEsc_(r.issuer || '—'), 'font-size:11px;color:#64748b;margin-top:2px;') +
           (r.driveFolderUrl ? trkP_('<a href="' + trkEsc_(r.driveFolderUrl) + '" style="color:#166534;font-weight:bold;text-decoration:none;' + TRK_FONT + '">📁 資料夾</a>', 'font-size:11px;margin-top:4px;') : '') + '</td>';
    h += '</tr>';
  });
  return h + '</table>';
}

// ── 活動 Activities：上週已執行（＝報告期間 週一～週日）＋ 本週預計（寄出日起 7 天） ──
var EVT_DEFAULT_TYPES = [
  { key: 'audit', label: '查核', color: '#dc2626', bg: '#fef2f2' },
  { key: 'campaign', label: 'Campaign', color: '#7c3aed', bg: '#ede9fe' },
  { key: 'meeting', label: '會議', color: '#0369a1', bg: '#e0f2fe' },
  { key: 'other', label: '其他', color: '#475569', bg: '#f1f5f9' }
];
// ── 循環活動：ev.repeat = daily/weekly/monthly/quarterly/yearly（從 ev.date 起算，ev.repeatUntil 選填結束日）。
//    只存一筆，用到時才展開成每一期（與 index.html evOccur、LINE 機器人 envEvOccur_ 同算法）；ev.noE = 只顯示在 LINE，週報不列 ──
var EVT_REPEATS = { daily: 1, weekly: 1, monthly: 1, quarterly: 1, yearly: 1 };
function evtAddPeriod_(ymd, rep, day) {
  var p = ymd.split('-').map(Number), y = p[0], m = p[1], d = p[2], dt;
  if (rep === 'daily') dt = new Date(Date.UTC(y, m - 1, d + 1));
  else if (rep === 'weekly') dt = new Date(Date.UTC(y, m - 1, d + 7));
  else {
    var mi = m - 1 + (rep === 'monthly' ? 1 : rep === 'quarterly' ? 3 : 12);
    var last = new Date(Date.UTC(y, mi + 1, 0)).getUTCDate();
    dt = new Date(Date.UTC(y, mi, Math.min(day || d, last)));
  }
  return dt.toISOString().slice(0, 10);
}
/** 活動在 from～to（yyyy-MM-dd）之間的每一期，各期是原活動的複本、date 換成該期日期 */
function evtExpand_(events, from, to) {
  var out = [];
  (events || []).forEach(function(ev) {
    if (!ev || !ev.date || ev.noE) return;
    var start = String(ev.date).slice(0, 10).replace(/\//g, '-');
    if (!EVT_REPEATS[ev.repeat] || !/^\d{4}-\d{2}-\d{2}$/.test(start)) { out.push(ev); return; }
    var end = ev.repeatUntil && ev.repeatUntil < to ? ev.repeatUntil : to;
    var day = Number(start.slice(8, 10)), d = start, g = 0;
    while (d <= end && g++ < 20000) {
      if (d >= from) { var c = JSON.parse(JSON.stringify(ev)); c.date = d; out.push(c); }
      d = evtAddPeriod_(d, ev.repeat, day);
    }
  });
  return out;
}
function trkWeekEvents_(data, today) {
  var from = trkParse_(today);
  var range = reportRange_();                 // 上週一～上週日，與信件抬頭的「報告期間」一致
  var past = [], list = [];
  var toIso = new Date(from.getTime() + 6 * 86400000).toISOString().slice(0, 10);   // from 是 UTC 零點
  evtExpand_(data.events, range.fromIso < today ? range.fromIso : today, toIso).forEach(function(ev) {
    if (!ev || !ev.date) return;
    var d = trkDaysLeft_(ev.date, today);
    if (d != null && d >= 0 && d <= 6) { list.push(ev); return; }   // 本週預計（今天起 7 天）
    var iso = String(ev.date).slice(0, 10).replace(/\//g, '-');
    if (iso >= range.fromIso && iso <= range.toIso) past.push(ev);  // 上週已執行（報告期間內）
  });
  var byDate = function(a, b) { return String(a.date).localeCompare(String(b.date)) || (b.starred ? 1 : 0) - (a.starred ? 1 : 0); };
  past.sort(byDate); list.sort(byDate);
  var to = new Date(from.getTime() + 6 * 86400000);
  return { past: past, list: list, pastFrom: range.from, pastTo: range.to,
           from: trkFmt_(from, '/'), to: trkFmt_(to, '/') };
}
// ── 環保委外項目（放在現場照片下方，小字；狀態不常變動，所以只做精簡列表） ──
var ENV_SCOPE_ST = [
  { key: 'Bidding',    zh: '招標中', bg: '#facc15', fg: '#713f12' },
  { key: 'SO waiting', zh: '待簽約', bg: '#dc2626', fg: '#ffffff' },
  { key: 'Ongoing',    zh: '執行中', bg: '#16a34a', fg: '#ffffff' },
  { key: 'Complete',   zh: '已完成', bg: '#9ca3af', fg: '#ffffff' }
];
function trkScopeHtml_(data) {
  var rows = (data && data.envScopes) || [];
  if (!rows.length) return '';
  var order = {}, stOf = {};
  ENV_SCOPE_ST.forEach(function (s, i) { order[s.key] = i; stOf[s.key] = s; });
  var sorted = rows.slice().sort(function (a, b) {
    var oa = order[a.status] == null ? 99 : order[a.status];
    var ob = order[b.status] == null ? 99 : order[b.status];
    return oa - ob;
  });
  var counts = [];
  ENV_SCOPE_ST.forEach(function (s) {
    var n = rows.filter(function (r) { return r.status === s.key; }).length;
    if (n) counts.push(s.zh + ' ' + n);
  });
  var h = trkSectionTitle_('🧭', '環保委外項目', 'ENV Scope',
    counts.join('　·　') + '　·　共 ' + rows.length + ' 項 · Outsourced environmental services', '#0369a1');
  var TD = 'padding:7px 10px;border-top:1px solid #e5e9ef;vertical-align:top;word-wrap:break-word;' + TRK_FONT;
  h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #d8dee6;margin-top:10px;">';
  h += '<tr bgcolor="#eef2f7">' +
       '<td bgcolor="#eef2f7" width="17%" style="padding:6px 10px;background-color:#eef2f7;' + TRK_FONT + '">' + trkP_('Supplier 廠商', 'font-size:10px;font-weight:bold;color:#475569;') + '</td>' +
       '<td bgcolor="#eef2f7" width="22%" style="padding:6px 10px;background-color:#eef2f7;' + TRK_FONT + '">' + trkP_('SR No. 請購單號', 'font-size:10px;font-weight:bold;color:#475569;') + '</td>' +
       '<td bgcolor="#eef2f7" style="padding:6px 10px;background-color:#eef2f7;' + TRK_FONT + '">' + trkP_('Scope 工作範疇', 'font-size:10px;font-weight:bold;color:#475569;') + '</td>' +
       '<td bgcolor="#eef2f7" width="15%" align="center" style="padding:6px 10px;background-color:#eef2f7;' + TRK_FONT + '">' + trkP_('Status 狀態', 'font-size:10px;font-weight:bold;color:#475569;') + '</td>' +
       '</tr>';
  sorted.forEach(function (r, i) {
    var bg = i % 2 === 0 ? '#ffffff' : '#f8fafc';
    var s = stOf[r.status] || ENV_SCOPE_ST[0];
    var notes = trkNoteLines_(r.note);
    var scopeCell = trkP_(trkEsc_(r.scope || ''), 'font-size:12px;color:#0f172a;line-height:1.5;');
    if (notes.length) scopeCell += trkP_(trkEsc_(notes.join(' / ')), 'font-size:10px;color:#94a3b8;margin-top:2px;line-height:1.45;');
    h += '<tr bgcolor="' + bg + '">' +
      '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' + trkP_(trkEsc_(r.supplier || 'TBC'), 'font-size:11px;font-weight:bold;color:#334155;') + '</td>' +
      '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' + trkP_(trkEsc_(r.sr || '—'), 'font-size:11px;color:#64748b;') + '</td>' +
      '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' + scopeCell + '</td>' +
      '<td bgcolor="' + bg + '" align="center" style="' + TD + 'background-color:' + bg + ';">' +
        '<table cellpadding="0" cellspacing="0" border="0" align="center"><tr><td bgcolor="' + s.bg + '" align="center" style="background-color:' + s.bg + ';padding:3px 8px;">' +
          trkP_(trkEsc_(s.key), 'font-size:10px;font-weight:bold;color:' + s.fg + ';white-space:nowrap;') +
          trkP_(trkEsc_(s.zh), 'font-size:9px;font-weight:bold;color:' + s.fg + ';white-space:nowrap;') +
        '</td></tr></table>' +
      '</td></tr>';
  });
  return h + '</table>';
}
function trkEventTable_(list, types, doTr, done) {
  var typeOf = function(key) {
    for (var i = 0; i < types.length; i++) if (types[i].key === key) return types[i];
    return { label: '其他', color: '#475569', bg: '#f1f5f9' };
  };
  var h = '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid #d8dee6;margin-top:10px;">';
  list.forEach(function(ev, i) {
    var bg = i % 2 === 0 ? '#ffffff' : '#f6f8fa';
    var t = typeOf(ev.typeKey);
    var wd = trkWeekdayZh_(ev.date);
    var md = String(ev.date).slice(5).replace('-', '/');
    var meta = [ev.area, ev.person].filter(Boolean).join(' · ');
    var notes = trkNoteLines_(ev.note);
    var TD = 'padding:10px 12px;border-top:1px solid #e5e9ef;vertical-align:top;word-wrap:break-word;' + TRK_FONT;
    h += '<tr bgcolor="' + bg + '">';
    h += '<td bgcolor="' + bg + '" width="18%" style="' + TD + 'background-color:' + bg + ';">' +
           trkP_(md, 'font-size:15px;font-weight:bold;color:' + (done ? '#15803d' : '#0f172a') + ';line-height:1.1;') +
           trkP_(wd, 'font-size:11px;color:#64748b;margin-top:2px;') + '</td>';
    h += '<td bgcolor="' + bg + '" width="17%" style="' + TD + 'background-color:' + bg + ';">' +
           '<table cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="' + (t.bg || '#f1f5f9') + '" style="background-color:' + (t.bg || '#f1f5f9') + ';padding:3px 8px;">' +
             trkP_(trkEsc_(t.label || '其他'), 'font-size:10px;font-weight:bold;color:' + (t.color || '#475569') + ';white-space:nowrap;') + '</td></tr></table>' +
           (done ? trkP_('✓ 已執行 Done', 'font-size:10px;font-weight:bold;color:#15803d;margin-top:4px;') : '') + '</td>';
    var body = trkP_((ev.starred ? '⭐ ' : '') + trkEsc_(ev.title || '（未命名）'), 'font-size:13px;font-weight:bold;color:#0f172a;');
    var titleEn = doTr ? tr_(ev.title || '') : '';
    if (titleEn) body += trkP_(trkEsc_(titleEn), 'font-size:11px;color:#8a97a8;margin-top:2px;line-height:1.45;');
    if (meta) body += trkZhEn_(meta, 'font-size:11px;color:#475569;margin-top:3px;', '', doTr);
    notes.forEach(function(l) {
      body += trkP_(trkEsc_(l), 'font-size:11px;color:#64748b;margin-top:3px;line-height:1.5;');
      var en = doTr ? tr_(l) : '';
      if (en) body += trkP_(trkEsc_(en), 'font-size:10px;color:#a3aec0;line-height:1.4;');
    });
    h += '<td bgcolor="' + bg + '" style="' + TD + 'background-color:' + bg + ';">' + body + '</td>';
    h += '</tr>';
  });
  return h + '</table>';
}
function trkEventsHtml_(data, today, doTr) {
  var w = trkWeekEvents_(data, today);
  var types = (data.eventTypes && data.eventTypes.length) ? data.eventTypes : EVT_DEFAULT_TYPES;
  var h = trkSectionTitle_('📅', '上週已執行及本週預計活動', 'Activities · Last Week &amp; This Week',
    '已執行 ' + w.pastFrom + ' ~ ' + w.pastTo + '　·　預計 ' + w.from + ' ~ ' + w.to +
    ' · Activities carried out last week and scheduled for this week', '#7c3aed');
  if (!w.past.length && !w.list.length) {
    return h + trkEmptyNote_('上週與本週都沒有排定的活動。', 'No activities recorded for last week or scheduled for this week.');
  }
  h += trkSubHead_('✅ 上週已執行（' + w.past.length + ' 場）Executed last week · ' + w.pastFrom + ' ~ ' + w.pastTo, '#15803d');
  h += w.past.length ? trkEventTable_(w.past, types, doTr, true)
                     : trkEmptyNote_('上週沒有排定的活動。', 'No activities were scheduled last week.');
  h += trkSubHead_('📌 本週預計（' + w.list.length + ' 場）Planned this week · ' + w.from + ' ~ ' + w.to, '#7c3aed');
  h += w.list.length ? trkEventTable_(w.list, types, doTr, false)
                     : trkEmptyNote_('本週沒有排定的活動。', 'No activities scheduled this week.');
  return h;
}

// ── 現場照片（兩欄，不裁切、原比例） ──
function trkPhotosHtml_(photos, doTr) {
  if (!photos.length) return '';
  var h = '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:12px;">';
  for (var i = 0; i < photos.length; i += 2) {
    h += '<tr>';
    [photos[i], photos[i + 1]].forEach(function(p, j) {
      h += '<td class="stat" width="50%" valign="top" style="padding:0 ' + (j ? '0 12px 6px' : '0 12px 0') + ';">';
      if (p) {
        h += '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #e2e8f0;background-color:#ffffff;">' +
          '<tr><td bgcolor="#eef2f6" align="center" style="background-color:#eef2f6;border-top:4px solid #16a34a;padding:0;">' +
            '<img src="cid:photo' + i + j + '" width="300" height="169" alt="' + trkEsc_(p.title || '') + '" style="width:100%;max-width:300px;height:auto;display:block;border:0;">' +
          '</td></tr>' +
          '<tr><td style="padding:10px 12px 12px;">' +
            trkZhEn_(p.title || '（未命名）', 'font-size:13px;font-weight:bold;color:#0f172a;', '', doTr) +
            (p.location ? trkP_('📍 ' + trkEsc_(p.location), 'font-size:11px;color:#475569;margin-top:4px;') + (doTr && tr_(p.location) ? trkP_(trkEsc_(tr_(p.location)), 'font-size:10px;color:#8a97a8;line-height:1.4;') : '') : '') +
            (p.date ? trkP_('🗓 ' + trkEsc_(p.date), 'font-size:11px;color:#94a3b8;margin-top:2px;') : '') +
          '</td></tr></table>';
      } else {
        h += '&nbsp;';
      }
      h += '</td>';
    });
    h += '</tr>';
  }
  return h + '</table>';
}

// ── 信件太大時自動縮圖 ──
// Apps Script 沒有原生縮圖 API，借 Drive 的縮圖端點取回指定寬度的圖（和 bulImageUrl_ 同一個端點）。
// 作法：每次挑「目前最大、而且還能再縮」的那張縮一階，總量一掉到預算以下就停手；
// 每種圖都有寬度下限（KPI 1280px、現場照片 720px），寧可信件大一點，也不會把圖縮到看不清楚。
var TRK_MAIL_BUDGET  = 6 * 1024 * 1024;          // 附件＋內嵌圖的原始位元組預算；base64 後約 +37%（≈8MB），連收件端常見的 10MB 上限也過得去
var TRK_MAIL_BUDGET2 = 2.5 * 1024 * 1024;        // 第一次寄出仍被以「信太大」擋下時改用的預算
var TRK_KPI_WIDTHS   = [2200, 1800, 1500, 1280]; // KPI 總結圖：字最小，所以下限拉到 1280px
var TRK_PHOTO_WIDTHS = [1280, 1024, 860, 720];   // 現場照片：畫框本來就是 1280×720，下限 720px

// ── 內文大小 ──
// Apps Script 每封信的 htmlBody 上限 200KB（超過會丟 Limit Exceeded: Email Body Size.），
// 中文一個字就 3 個位元組，追蹤事項一多很容易撞到。留 30KB 給外框與頁首頁尾。
var TRK_BODY_MAX = 170 * 1000;
function trkTextBytes_(s) { try { return Utilities.newBlob(String(s)).getBytes().length; } catch(e) { return String(s).length * 2; } }

// parts：[{html, order, zh, en}]；order>0 的可省略，數字小的先省略
function trkTrimBody_(parts, maxBytes) {
  var join = function() { return parts.map(function(p){ return p.html; }).join(''); };
  var size = function() { return trkTextBytes_(trkSlimFont_(join())); };   // 用瘦身後的大小判斷
  var cur = size(), before = cur, dropped = [], guard = 0;
  while (cur > maxBytes && guard++ < 20) {
    var next = null;
    parts.forEach(function(p){ if (p.order > 0 && (!next || p.order < next.order)) next = p; });
    if (!next) break;                                   // 只剩不能省略的區塊了
    next.html = trkEmptyNote_('（本次信件內容太長，「' + next.zh + '」已省略，請到環保 E-System 查看）',
                              'Omitted to keep this email within the size limit · ' + next.en);
    next.order = 0; dropped.push(next.zh);
    cur = size();
  }
  if (dropped.length) Logger.log('內文超過 ' + maxBytes + ' 位元組，已省略：' + dropped.join('、') + '（' + before + ' → ' + cur + '）');
  return { body: join(), before: before, after: cur, dropped: dropped };
}

function trkBlobBytes_(b) { try { return b.getBytes().length; } catch(e) { return 0; } }
// 登記一張「信太大時可以縮」的圖：縮好後寫回原本的容器（attachments 陣列或 inline 物件）
function trkAddShrinkable_(list, fileId, blob, widths, holder, key) {
  if (!fileId) return;
  list.push({ fileId: fileId, blob: blob, widths: widths, apply: function(nb) { holder[key] = nb; } });
}
function trkMB_(n) { return (n / 1048576).toFixed(1) + 'MB'; }

function trkThumbBlob_(fileId, width) {
  var resp = UrlFetchApp.fetch('https://drive.google.com/thumbnail?id=' + fileId + '&sz=w' + width,
    { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true, followRedirects: true });
  if (resp.getResponseCode() !== 200) throw new Error('HTTP ' + resp.getResponseCode());
  var blob = resp.getBlob();
  if (String(blob.getContentType() || '').indexOf('image') !== 0) throw new Error('回傳的不是圖片');
  return blob;
}

// items：[{ fileId, blob, widths, apply(newBlob) }]；apply 會把縮好的圖寫回 inline / attachments
// 可以重複呼叫（用更小的預算再縮一輪），每張圖會從上次停下的寬度繼續往下縮
function fitMailSize_(items, budget) {
  items = items || [];
  items.forEach(function(it) {
    if (it.bytes == null) it.bytes = trkBlobBytes_(it.blob);
    if (it.step == null) it.step = -1;
  });
  var total = function() { var s = 0; items.forEach(function(it){ s += it.bytes; }); return s; };
  var before = total(), notes = [], shrunk = 0, guard = 0;
  while (total() > budget && guard++ < 60) {
    var cand = null;
    items.forEach(function(it) {
      if (it.step + 1 >= it.widths.length) return;         // 已經到寬度下限，不再動它
      if (!cand || it.bytes > cand.bytes) cand = it;
    });
    if (!cand) break;                                      // 全部都到下限了：不再犧牲畫質
    cand.step++;
    var w = cand.widths[cand.step];
    try {
      var nb = trkThumbBlob_(cand.fileId, w);
      var nbytes = trkBlobBytes_(nb);
      if (!nbytes || nbytes >= cand.bytes) { cand.step = cand.widths.length; continue; }  // 沒變小就別換
      var ext = String(nb.getContentType() || '').indexOf('png') >= 0 ? 'png' : 'jpg';
      nb.setName(String(cand.blob.getName() || 'image').replace(/\.[^.]+$/, '') + '.' + ext);
      cand.blob = nb; cand.bytes = nbytes; cand.apply(nb); shrunk++;
      notes.push(nb.getName() + ' → ' + w + 'px');
    } catch(e) {
      cand.step = cand.widths.length;                      // 這張縮不了（Drive 縮圖還沒產生等）就跳過
      Logger.log('縮圖失敗 ' + cand.fileId + ' @' + w + 'px：' + e.message);
    }
  }
  var after = total();
  if (shrunk) Logger.log('信件圖片自動縮小：' + trkMB_(before) + ' → ' + trkMB_(after) + '（' + notes.join('、') + '）');
  return { before: before, after: after, shrunk: shrunk, over: after > budget,
           note: shrunk ? ('圖片自動縮小 ' + trkMB_(before) + '→' + trkMB_(after)) : '' };
}

// ── 組信（預覽與寄送共用）。回傳 {subject, html, inline:{cid:blob}, attachments:[blob], …} ──
function buildTrackerMail_(opts) {
  opts = opts || {};
  var mc = getMailConfig_();
  var doTr = mc.translate !== false;
  var today = trkTodayStr_();
  var range = reportRange_();
  var data  = getAllData();
  var tasks = (data.tasks || []).filter(function(t){ return t && !t.done; });
  // 本報告期間內（週一～週日）打勾完成的事項；doneAt 由前端打勾時寫入，舊資料沒有就不列
  var doneInRange = (data.tasks || []).filter(function(t){
    if (!t || !t.done || !t.doneAt) return false;
    var d = String(t.doneAt).slice(0, 10);
    return d >= range.fromIso && d <= range.toIso;
  }).sort(function(a, b){ return String(a.doneAt).localeCompare(String(b.doneAt)); });

  var priOrd = { high: 0, mid: 1, low: 2 };
  tasks.sort(function(a, b) {
    var pa = priOrd[a.priority || 'mid'], pb = priOrd[b.priority || 'mid'];
    if (pa !== pb) return pa - pb;
    return String(a.deadline || '9999').localeCompare(String(b.deadline || '9999'));
  });
  var overdue = [], thisWeek = [], later = [];
  tasks.forEach(function(t) {
    var d = trkDaysLeft_(t.deadline, today);
    if (d != null && d < 0) overdue.push(t);
    else if (d != null && d <= 6) thisWeek.push(t);
    else later.push(t);
  });
  var byDeadline = function(a, b){ return String(a.deadline || '').localeCompare(String(b.deadline || '')); };
  overdue.sort(byDeadline); thisWeek.sort(byDeadline);

  // 改善單（已逾期 + 7 天內到期）— 來源是改善單系統 GAS；讀不到也不能讓週報失敗
  var ncr = [], ncrErr = '', ncrStat = null;
  try { ncrStat = getNcrOpenFromGas_(7, range); ncr = ncrStat.records || []; }
  catch(e) { ncrErr = e.message; }
  var ncrOverdue = ncr.filter(function(r){ return r.daysLeft < 0; });
  var ncrSoon    = ncr.filter(function(r){ return r.daysLeft >= 0; });

  // 附件與內嵌圖片
  var inline = {}, attachments = [], sizeCtl = [];   // sizeCtl：信太大時可以縮的圖，交給 fitMailSize_
  var kpi = mc.kpi, kpiOk = false, kpiSource = '';
  // 本週（報告期間的週一之後）同步或上傳過的圖才算新；否則由系統自己畫一張
  var kpiFresh = !!(kpi && kpi.fileId && kpi.uploadedAt && kpi.uploadedAt >= range.fromIso + 'T00:00:00');
  if (opts.noBlobs) {
    kpiOk = true; kpiSource = kpiFresh ? (kpi.source || 'upload') : 'slides-preview';
  } else {
    if (kpiFresh) {
      try {
        var kb = DriveApp.getFileById(kpi.fileId).getBlob();
        var ext = (kb.getContentType() || '').indexOf('png') >= 0 ? 'png' : 'jpg';
        kb.setName('ENV_KPI_Summary_' + range.fromIso + '_' + range.toIso + '.' + ext);
        attachments.push(kb); kpiOk = true; kpiSource = kpi.source || 'upload';
        trkAddShrinkable_(sizeCtl, kpi.fileId, kb, TRK_KPI_WIDTHS, attachments, attachments.length - 1);
      } catch(e) { Logger.log('KPI 圖讀取失敗：' + e.message); }
    }
    if (!kpiOk) {
      try {
        var ks = makeKpiSlideAndStore_('slides');
        var kb2 = DriveApp.getFileById(ks.kpi.fileId).getBlob();
        kb2.setName('ENV_KPI_Summary_' + range.fromIso + '_' + range.toIso + '.png');
        attachments.push(kb2); kpiOk = true; kpiSource = 'slides';
        trkAddShrinkable_(sizeCtl, ks.kpi.fileId, kb2, TRK_KPI_WIDTHS, attachments, attachments.length - 1);
      } catch(e) { Logger.log('KPI 圖自動產生失敗：' + e.message); }
    }
  }
  // 只放上次寄出之後上傳的照片（沒有 uploadedAt 的舊資料也放）；寄出後會封存，不會再出現
  var photos = [];
  (mc.photos || []).forEach(function(p, idx) {
    if (!p || !p.fileId) return;
    if (mc.lastSentAt && p.uploadedAt && p.uploadedAt <= mc.lastSentAt) return;
    if (opts.noBlobs) { photos.push(p); return; }
    try {
      var b = DriveApp.getFileById(p.fileId).getBlob(); b.setName('photo' + (idx + 1) + '.jpg'); photos.push(p);
      var n = photos.length - 1, cid = 'photo' + (n - (n % 2)) + (n % 2);
      inline[cid] = b;
      trkAddShrinkable_(sizeCtl, p.fileId, b, TRK_PHOTO_WIDTHS, inline, cid);
    }
    catch(e) { Logger.log('照片讀取失敗：' + (p.title || p.fileId) + ' ' + e.message); }
  });

  // 其他附件（設定頁 ⑥）：原檔附上，不縮；照片的大小預算扣掉這些附件的大小
  var attachList = [], attachBytes = 0;
  (mc.attachments || []).forEach(function(a) {
    if (!a || !a.fileId) return;
    if (opts.noBlobs) { attachList.push(a); return; }
    try {
      var ab = DriveApp.getFileById(a.fileId).getBlob(); ab.setName(a.name || ab.getName());
      attachments.push(ab); attachList.push(a); attachBytes += trkBlobBytes_(ab);
    } catch(e) { Logger.log('附件讀取失敗：' + (a.name || a.fileId) + ' ' + e.message); }
  });

  var total = tasks.length;
  var dateLine = today + '（' + trkWeekdayZh_(today) + '）';
  // 內文分段組裝：Apps Script 的「電子郵件內文大小」上限是 200KB，追蹤事項一多就會超過而整封寄不出去。
  // add(html) 的區塊一定保留；add(html, 順序, 中文名, 英文名) 的區塊在超過上限時會依順序被換成一行說明（見 trkTrimBody_）。
  var parts = [];
  var add = function(html, order, zh, en) { if (html) parts.push({ html: html, order: order || 0, zh: zh || '', en: en || '' }); };
  var body;

  // 開頭文字
  var intro = trkIntroHtml_(mc.intro);
  if (intro) add('<table width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:8px;"><tr>' +
    '<td bgcolor="#f6faf7" style="background-color:#f6faf7;border:1px solid #d9e7dd;border-left:5px solid #16a34a;padding:18px 22px 10px;">' + intro + '</td></tr></table>');

  // KPI 卡片
  add(trkKpiStrip_(range, [
    trkKpiWide_(String(ncr.length), '改善單待處理', 'Pending · NCR / WM', '#ea580c',
      ncrOverdue.length ? '⚠ 逾期 ' + ncrOverdue.length + ' · 7 天內 ' + ncrSoon.length : (ncr.length ? '7 天內到期 ' + ncrSoon.length + ' 筆' : '✓ 無待處理'),
      ncrOverdue.length ? ncrOverdue.length + ' overdue · ' + ncrSoon.length + ' due in 7d' : (ncr.length ? ncrSoon.length + ' due within 7 days' : 'Nothing pending'), '筆', 'first', '🔧', '#16a34a'),
    trkKpiWide_(ncrStat ? String(ncrStat.closedInRange) : '—', '改善單本期結案', 'Closed this period', '#16a34a',
      ncrStat ? '✓ 累計結案 ' + ncrStat.closed + ' 件' : '資料暫時無法讀取',
      ncrStat ? ncrStat.closed + ' closed in total' : 'Data unavailable', '件', 'last', '✅', '#16a34a')
  ], [
    trkKpiCard_(String(overdue.length), '追蹤事項逾期', 'Overdue', '#dc2626',
      overdue.length ? '⚠ 請優先處理' : '✓ 無逾期', overdue.length ? 'Action needed' : 'All on track', '項', 'first', '🕒', '#16a34a'),
    trkKpiCard_(String(thisWeek.length), '本週到期', 'Due this week', '#d97706',
      thisWeek.length ? '本週內完成' : '✓ 本週無到期', thisWeek.length ? 'Due within 7 days' : 'Nothing due this week', '項', 'mid', '📅', '#16a34a'),
    trkKpiCard_(String(later.length), '排程中', 'Scheduled', '#0369a1', '7 天後到期', 'Due after 7 days', '項', 'mid', '📌', ''),
    trkKpiCard_(String(doneInRange.length), '本期完成', 'Completed', '#16a34a',
      doneInRange.length ? '✓ 已完成' : '本期尚無完成', doneInRange.length ? 'Done this period' : 'None this period', '項', 'last', '✅', '#16a34a')
  ]));

  // 事故通報（KPI 卡片正下方，淺紅底；有填才出現，一定保留不省略）
  var incidents = cleanIncidents_(mc.incidents);
  if (incidents.length) add(trkIncidentsHtml_(incidents, today, doTr));

  // 特別事件（事故通報下方，金色底；有填才出現，一定保留不省略）
  var specials = cleanSpecials_(mc.specials);
  if (!opts.noBlobs) specials.forEach(function(x, i) {
    x.photos.forEach(function(p, n) {
      var cid = 'sev' + i + '_' + n;
      try {
        var b = DriveApp.getFileById(p.fileId).getBlob(); b.setName(cid + '.jpg');
        inline[cid] = b;
        trkAddShrinkable_(sizeCtl, p.fileId, b, TRK_PHOTO_WIDTHS, inline, cid);
      } catch(e) { Logger.log('特別事件照片讀取失敗：' + p.fileId + ' ' + e.message); p.missing = true; }
    });
    x.photos = x.photos.filter(function(p){ return !p.missing; });
  });
  if (specials.length) add(trkSpecialsHtml_(specials, doTr));

  // 改善單
  add(trkSectionTitle_('🛠️', '改善單狀態', 'Improvement Notice Status',
    (kpiOk ? '<b>📎 統計表如附件</b>（改善單 KPI 總結圖）· Statistics: see the attached KPI summary image' + (kpiSource === 'slides' ? '，系統依最新資料自動產生' : '') + '<br>' : '') +
    '以下列出已逾期與 7 天內到期的 NCR / WM · Overdue and due within 7 days', '#ea580c'));
  if (ncrStat) add(trkP_('目前總計 ' + ncrStat.total + ' 件，未結案 ' + ncrStat.open + ' 件、已結案 ' + ncrStat.closed + ' 件　·　Total ' + ncrStat.total + ', open ' + ncrStat.open + ', closed ' + ncrStat.closed, 'font-size:11px;color:#64748b;margin-top:8px;'));
  if (ncrErr) add(trkEmptyNote_('改善單資料暫時無法讀取：' + trkEsc_(ncrErr), 'Improvement notice data is temporarily unavailable.'));
  else if (!ncr.length) add(trkEmptyNote_('沒有逾期或 7 天內到期的改善單。', 'No overdue notices and none due within 7 days.'));
  if (ncrOverdue.length) { add(trkSubHead_('🔴 已逾期（' + ncrOverdue.length + ' 筆）Overdue', '#b91c1c') + trkNcrTable_(ncrOverdue, doTr),
                               6, '改善單逾期明細 ' + ncrOverdue.length + ' 筆', 'Overdue improvement notices'); }
  if (ncrSoon.length)    { add(trkSubHead_('🟠 7 天內到期（' + ncrSoon.length + ' 筆）Due within 7 days', '#b45309') + trkNcrTable_(ncrSoon, doTr),
                               5, '改善單 7 天內到期明細 ' + ncrSoon.length + ' 筆', 'Improvement notices due within 7 days'); }

  // 追蹤事項
  add(trkSectionTitle_('📋', '追蹤事項', 'Tracker Items',
    '依優先度與期限排序 · Sorted by priority and deadline' +
    (doneInRange.length ? '<br><b>✅ 本期完成 ' + doneInRange.length + ' 項</b>（列於最後）· ' + doneInRange.length + ' item(s) completed this period, listed at the end' : ''), '#16a34a'));
  if (!total) add(trkEmptyNote_('目前沒有未完成的追蹤事項。' + (doneInRange.length ? '本期完成 ' + doneInRange.length + ' 項，詳見下表。' : ''),
    'No open tracker items.' + (doneInRange.length ? ' ' + doneInRange.length + ' item(s) completed this period, listed below.' : '')));
  if (overdue.length)  { add(trkSubHead_('🔴 已逾期（' + overdue.length + ' 項）Overdue', '#b91c1c') + trkTaskTable_(overdue, today, doTr),
                             8, '逾期明細 ' + overdue.length + ' 項', 'Overdue tracker items'); }
  if (thisWeek.length) { add(trkSubHead_('🟠 本週到期（' + thisWeek.length + ' 項）Due this week', '#b45309') + trkTaskTable_(thisWeek, today, doTr),
                             7, '本週到期明細 ' + thisWeek.length + ' 項', 'Tracker items due this week'); }
  if (later.length)    { add(trkSubHead_('🔵 排程中（' + later.length + ' 項）Scheduled', '#0369a1') + trkTaskTable_(later, today, doTr),
                             3, '排程中（7 天後才到期）' + later.length + ' 項', 'Scheduled items, due after 7 days'); }
  if (doneInRange.length) {
    add(trkSubHead_('✅ 本期完成（' + doneInRange.length + ' 項）Completed this period · ' + range.from + ' ~ ' + range.to, '#15803d') +
        trkDoneTable_(doneInRange, doTr),
        4, '本期完成 ' + doneInRange.length + ' 項', 'Items completed this period');
  }

  // 上週已執行及本週預計活動（照片上方）
  var evHtml = '';
  try { evHtml = trkEventsHtml_(data, today, doTr); } catch(e) { Logger.log('活動區塊產生失敗：' + e.message); }
  add(evHtml, 2, '上週已執行及本週預計活動', 'Activities last &amp; this week');

  // 現場照片
  if (photos.length) {
    add(trkSectionTitle_('📸', '現場照片', 'Site Photos', '報告期間 ' + range.from + ' ~ ' + range.to + ' 的環保活動與現場紀錄 · Environmental activities and site records for the report period', '#0ea5e9') +
        trkPhotosHtml_(photos, doTr));
  }

  // 其他附件清單
  if (attachList.length) {
    add(trkSectionTitle_('📎', '其他附件', 'Attachments', '共 ' + attachList.length + ' 個檔案，請見信件附件 · ' + attachList.length + ' file(s) attached to this email', '#64748b') +
        attachList.map(function(a) {
          return trkP_('• ' + trkEsc_(a.name || '') + (a.size ? ' <span style="color:#94a3b8;' + TRK_FONT + '">(' + (a.size >= 1048576 ? (a.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(a.size / 1024)) + ' KB') + ')</span>' : ''),
                       'font-size:13px;color:#1e293b;margin-top:6px;');
        }).join(''));
  }

  // 環保委外項目（照片下方）
  try { add(trkScopeHtml_(data), 1, '環保委外項目', 'Outsourced environmental scopes'); } catch(e) { Logger.log('委外項目區塊產生失敗：' + e.message); }

  trFlush_();
  // 內文超過上限就依序捨棄可省略的區塊（先委外項目、活動，再排程中、本期完成），確保信一定寄得出去
  var trim = trkTrimBody_(parts, opts.bodyMax || TRK_BODY_MAX);
  body = trim.body;

  var html =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>ENV Weekly Report</title>' +
    '<!--[if mso]><style>table,td,p,a,span,div,li{font-family:\'Microsoft JhengHei\',\'Segoe UI\',Arial,sans-serif !important;' +
      'mso-fareast-font-family:\'Microsoft JhengHei\' !important;mso-ascii-font-family:\'Microsoft JhengHei\' !important;mso-hansi-font-family:\'Microsoft JhengHei\' !important;}</style><![endif]-->' +
    '<style>@media only screen and (max-width:620px){.wrap{width:100% !important;}.stat{display:block !important;width:100% !important;padding:0 0 10px !important;}.pad{padding-left:16px !important;padding-right:16px !important;}.hdr-r{display:block !important;text-align:left !important;padding-top:0 !important;}}</style>' +
    '</head><body style="margin:0;padding:0;background-color:#edf1f5;">' +
    '<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#edf1f5" style="background-color:#edf1f5;"><tr><td align="center" style="padding:24px 12px;">' +
    '<!--[if mso]><table width="680" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->' +
    '<table class="wrap" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:680px;background-color:#ffffff;border:1px solid #d3dbe4;">' +
    // 頁首
    '<tr><td bgcolor="#0b1f33" style="background-color:#0b1f33;padding:0;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0"><tr>' +
        '<td class="pad" valign="top" style="padding:26px 28px 22px;">' +
          '<img src="cid:logo" width="132" height="46" alt="NMDC Energy" style="display:block;border:0;width:132px;height:46px;">' +
          trkP_('EHS DEPARTMENT &nbsp;·&nbsp; ENVIRONMENTAL', 'font-size:10px;letter-spacing:2.5px;color:#7fa6cf;margin-top:10px;') +
          trkP_('環保部門週報', 'font-size:26px;font-weight:bold;color:#ffffff;margin-top:8px;letter-spacing:1px;') +
          trkP_('ENV Weekly Report', 'font-size:17px;font-weight:bold;color:#86efac;margin-top:2px;') +
          trkP_('追蹤事項及改善單狀態 · Tracker &amp; Improvement Notice Status', 'font-size:12px;color:#b9c8d8;margin-top:8px;') +
        '</td>' +
        '<td class="pad hdr-r" valign="top" align="right" width="210" style="padding:26px 28px 22px 0;">' +
          '<table cellpadding="0" cellspacing="0" border="0" align="right" style="border:1px solid #2f5f8f;"><tr><td bgcolor="#123456" style="background-color:#123456;padding:10px 14px;">' +
            trkP_('REPORT PERIOD 報告期間', 'font-size:9px;letter-spacing:1.5px;color:#7fa6cf;') +
            trkP_(range.from + ' ~ ' + range.to, 'font-size:14px;font-weight:bold;color:#ffffff;margin-top:4px;white-space:nowrap;') +
          '</td></tr></table>' +
          trkP_('Issued ' + dateLine, 'font-size:10px;color:#7fa6cf;margin-top:10px;') +
        '</td>' +
      '</tr></table>' +
    '</td></tr>' +
    '<tr><td bgcolor="#16a34a" style="background-color:#16a34a;font-size:0;line-height:0;height:5px;">&nbsp;</td></tr>' +
    // 內容
    '<tr><td class="pad" style="padding:18px 28px 8px;">' + body + '</td></tr>' +
    // 按鈕
    '<tr><td align="center" style="padding:28px 28px 6px;">' +
      '<table cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="#16a34a" align="center" style="background-color:#16a34a;padding:13px 34px;">' +
        '<a href="' + SYSTEM_URL + '" style="color:#ffffff;font-size:15px;font-weight:bold;text-decoration:none;display:inline-block;' + TRK_FONT + '">🌿 開啟 E-System &nbsp;Open System</a>' +
      '</td></tr></table>' +
      trkP_('若按鈕無法點擊，請複製此連結 If the button does not work, copy this link:<br><a href="' + SYSTEM_URL + '" style="color:#166534;' + TRK_FONT + '">' + SYSTEM_URL + '</a>', 'font-size:10px;color:#94a3b8;margin-top:12px;line-height:1.6;') +
    '</td></tr>' +
    // 頁尾
    '<tr><td bgcolor="#f8fafc" class="pad" style="background-color:#f8fafc;border-top:1px solid #e5e9ef;padding:14px 28px;">' +
      trkP_('此信件由 Environmental E-System 於每' + mailSchedule_().zh + ' 自動寄出；收件者、開頭文字與現場照片可在系統「追蹤事項 → 📧 週報設定」調整。' +
            (doTr ? '英文小字由系統自動翻譯，僅供參考。' : '') +
            '<br>Automated weekly report · NMDC Energy EHS Department' + (doTr ? ' · English lines are machine-translated for reference.' : ''), 'font-size:11px;color:#94a3b8;line-height:1.6;') +
    '</td></tr>' +
    '</table>' +
    '<!--[if mso]></td></tr></table><![endif]-->' +
    '</td></tr></table></body></html>';

  html = trkSlimFont_(html);   // 拿掉重複的字型宣告（外觀不變，內文大小砍一半以上）
  var bodyBytes = trkTextBytes_(html);

  var subject = 'ENV WEEKLY REPORT (' + range.from + '~' + range.to + ')';
  // 附件＋內嵌圖太大就先自動縮到預算內（有寬度下限，不會縮到看不清楚）
  var size = opts.noBlobs ? null : fitMailSize_(sizeCtl, opts.sizeBudget || Math.max(TRK_MAIL_BUDGET2, TRK_MAIL_BUDGET - attachBytes));
  return { subject: subject, html: html, inline: inline, attachments: attachments, range: range, sizeCtl: sizeCtl, size: size,
           bodyBytes: bodyBytes, trimmed: trim.dropped,
           total: total, overdue: overdue.length, thisWeek: thisWeek.length, ncr: ncr.length,
           photos: photos.length, photoList: photos, kpi: kpiOk, kpiSource: kpiSource,
           incidents: incidents.length, incidentList: incidents, attachList: attachList,
           specials: specials.length, specialList: specials };
}

// ── 寄送失敗警示信 ──
// 週報／提醒信只要沒寄成功（排程或手動、任何原因），就另外寄一封純文字警示信通知負責人，
// 不然失敗只會留在寄送紀錄裡，沒人打開設定頁就不會發現。
// 這封信刻意做得很小（沒有附件、沒有內嵌圖），才不會因為同樣的大小限制一起失敗。
var TRK_ALERT_TO = 'paul.tong@nmdc-group.com';
var _trkAlerted = false;   // 同一次執行只寄一封，避免觸發器與 sendTrackerMail_ 各寄一次

function explainSendError_(s) {
  s = String(s || '');
  if (/body size|內文大小/i.test(s)) return '信件內文超過 Apps Script 的 200KB 上限。系統已自動精簡（字型瘦身＋省略次要區塊）仍不夠，請到週報設定把追蹤事項的備註縮短，或先結掉一些事項。';
  if (/attachment|附件/i.test(s)) return '附件（現場照片＋KPI 總結圖）總大小超過上限。系統已自動縮圖仍不夠，請減少這次的照片張數。';
  if (/quota|limit exceeded/i.test(s)) return '可能是當日寄信額度用完或超過其他 Apps Script 配額，通常隔天會恢復。';
  if (/authoriz|permission|授權|script\.external_request/i.test(s)) return '後端授權失效，請到 Apps Script 編輯器手動執行一次 testMailLog() 重新授權。';
  if (/收件者|recipient/i.test(s)) return '收件者沒設定或格式不對，請到「📧 週報設定 ①」確認。';
  if (/停用/.test(s)) return '週報自動寄送目前是關閉的，所以排程沒有寄出。要恢復請到「📧 週報設定 ①」勾選「啟用每週自動寄出」。';
  return '';
}

function alertSendFailure_(kind, errMsg, extra) {
  if (_trkAlerted) return;
  _trkAlerted = true;
  var when = '';
  try { when = Utilities.formatDate(new Date(), MAIL_TZ, 'yyyy-MM-dd HH:mm'); } catch(e) { when = new Date().toISOString(); }
  var hint = explainSendError_(errMsg);
  var P = 'margin:0 0 10px;' + TRK_FONT_IN + 'font-size:14px;color:#1e293b;line-height:1.7;';
  try {
    MailApp.sendEmail({
      to: TRK_ALERT_TO,
      name: 'NMDC ENV E-System',
      subject: '⚠️ ENV WEEKLY REPORT 寄送失敗（' + kind + '）' + when,
      htmlBody:
        '<div style="' + TRK_FONT_IN + 'max-width:620px;">' +
        '<div style="background-color:#0b1f33;padding:16px 20px;">' +
          '<p style="margin:0;' + TRK_FONT_IN + 'font-size:16px;font-weight:bold;color:#ffffff;">⚠️ 週報寄送失敗 Weekly report delivery failed</p>' +
          '<p style="margin:4px 0 0;' + TRK_FONT_IN + 'font-size:12px;color:#86efac;">' + trkEsc_(kind) + '　·　' + trkEsc_(when) + '</p>' +
        '</div>' +
        '<div style="border:1px solid #d3dbe4;border-top:0;padding:18px 20px;">' +
          '<p style="' + P + '"><b>錯誤訊息：</b><br><span style="color:#b91c1c;">' + trkEsc_(errMsg) + '</span></p>' +
          (hint ? '<p style="' + P + 'background-color:#fff7ed;border-left:4px solid #ea580c;padding:10px 12px;"><b>可能原因與處理：</b><br>' + trkEsc_(hint) + '</p>' : '') +
          (extra ? '<p style="' + P + 'font-size:12px;color:#64748b;">' + trkEsc_(extra) + '</p>' : '') +
          '<p style="' + P + 'font-size:12px;color:#64748b;">處理完請到環保 E-System →「📧 週報設定」按「📤 立即寄出週報」補寄（補寄一樣會封存這次的現場照片）。完整紀錄在設定頁的「⑤ 寄送紀錄」。</p>' +
          '<p style="margin:0;' + TRK_FONT_IN + 'font-size:11px;color:#94a3b8;">本信由環保 E-System 自動發出 · NMDC Energy EHS Department</p>' +
        '</div></div>'
    });
    Logger.log('已寄出「寄送失敗」通知 → ' + TRK_ALERT_TO);
  } catch(e) {
    Logger.log('連「寄送失敗」通知都寄不出去：' + e.message);
  }
}

// ── 寄送週報 ──
// source：'trigger'（每週排程）或 'manual'（設定頁按鈕）；testTo 有值 = 測試信
function sendTrackerMail_(testTo, source) {
  var mc = getMailConfig_();
  var to = normalizeMails_(testTo);
  var cc = '';
  var type = testTo ? '測試信' : '週報';
  var src = source === 'trigger' ? '自動' : '手動';
  var fail = function(msg) {
    logMail_({ type: type, source: src, to: to || mc.to, cc: cc || mc.cc, subject: '', ok: false, note: msg });
    if (!testTo) alertSendFailure_(type + '／' + src, msg, '收件者：' + (to || mc.to || '（未設定）'));   // 測試信失敗時人就在螢幕前，不用再寄警示
    return { ok: false, error: msg };
  };
  if (!to) {
    if (!mc.enabled) return fail('週報寄送已停用（請到設定頁啟用）');
    to = normalizeMails_(mc.to);
    cc = normalizeMails_(mc.cc);
    if (!to) return fail('尚未設定收件者');
  }
  var m, opt;
  try {
    m = buildTrackerMail_();
    opt = { to: to, subject: (testTo ? '【測試】' : '') + m.subject, htmlBody: m.html, name: mc.senderName };
    if (cc) opt.cc = cc;
    m.inline.logo = nmdcLogoBlob_();
    if (Object.keys(m.inline).length) opt.inlineImages = m.inline;
    if (m.attachments.length) opt.attachments = m.attachments;
    try {
      MailApp.sendEmail(opt);
    } catch(e1) {
      var em = String(e1.message || '');
      if (/body size|內文大小/i.test(em)) {
        // 內文還是超過 Apps Script 上限：用更嚴格的內文預算重組一次（會多省略幾個區塊）再寄
        Logger.log('內文太大（' + em + '），改用更精簡的版本重寄一次');
        m = buildTrackerMail_({ bodyMax: 110 * 1000 });
        opt.htmlBody = m.html;
        m.inline.logo = nmdcLogoBlob_();
        opt.inlineImages = m.inline;
        if (m.attachments.length) opt.attachments = m.attachments; else delete opt.attachments;
        MailApp.sendEmail(opt);
      } else if (/size|too large|limit exceeded|attachment/i.test(em)) {
        // 附件／內嵌圖太大：用更小的預算再縮一輪重寄（縮好的圖會直接寫回 opt 裡的同一個物件）
        Logger.log('附件太大（' + em + '），自動再縮小圖片重寄一次');
        var s2 = fitMailSize_(m.sizeCtl, TRK_MAIL_BUDGET2);
        if (!s2.shrunk) throw new Error(em + '（圖片已在畫質下限，無法再縮；請減少照片張數，目前 ' + m.photos + ' 張）');
        m.size = { before: (m.size && m.size.before) || s2.before, after: s2.after, shrunk: ((m.size && m.size.shrunk) || 0) + s2.shrunk,
                   over: s2.over, note: '圖片自動縮小 ' + trkMB_((m.size && m.size.before) || s2.before) + '→' + trkMB_(s2.after) + '（重寄）' };
        MailApp.sendEmail(opt);
      } else throw e1;
    }
  } catch(err) {
    var msg = (m ? '寄送失敗：' : '組信失敗：') + err.message;
    logMail_({ type: type, source: src, to: to, cc: cc, subject: m ? m.subject : '', ok: false, note: msg });
    if (!testTo) alertSendFailure_(type + '／' + src, err.message,
      '收件者：' + to + (cc ? '（CC ' + cc + '）' : '') + (m ? '　·　內文 ' + Math.round(m.bodyBytes / 1024) + 'KB、照片 ' + m.photos + ' 張' : '　·　組信階段就失敗了'));
    throw new Error(msg);
  }
  if (!testTo) markMailSent_(m.photoList, m.range, m.incidentList, m.attachList, m.specialList);
  var quota = -1; try { quota = MailApp.getRemainingDailyQuota(); } catch(e) {}
  var note = (m.incidents ? '事故 ' + m.incidents + ' 筆，' : '') + (m.specials ? '特別事件 ' + m.specials + ' 筆，' : '') + (m.attachList && m.attachList.length ? '其他附件 ' + m.attachList.length + ' 個，' : '') + '待辦 ' + m.total + '，逾期 ' + m.overdue + '，改善單 ' + ((m.ncr && m.ncr.open != null) ? m.ncr.open : '-') + '，照片 ' + m.photos + ' 張，KPI 圖' + (m.kpi ? '有' : '無') + (m.kpiSource ? '（' + m.kpiSource + '）' : '') +
             (m.size ? '，圖片 ' + trkMB_(m.size.after) + (m.size.shrunk ? '（自 ' + trkMB_(m.size.before) + ' 自動縮小 ' + m.size.shrunk + ' 張）' : '') : '') +
             '，內文 ' + Math.round(m.bodyBytes / 1024) + 'KB' + ((m.trimmed && m.trimmed.length) ? '（已省略：' + m.trimmed.join('、') + '）' : '');
  logMail_({ type: type, source: src, to: to, cc: cc, subject: opt.subject, ok: true, note: note });
  Logger.log('週報已寄出 → ' + to + (cc ? ' (cc ' + cc + ')' : '') + '；' + m.subject + '；' + note);
  return { ok: true, to: to, cc: cc, subject: opt.subject, total: m.total, overdue: m.overdue, thisWeek: m.thisWeek, ncr: m.ncr, photos: m.photos, kpi: m.kpi, quota: quota,
           imgBytes: m.size ? m.size.after : 0, imgShrunk: m.size ? m.size.shrunk : 0, imgNote: (m.size && m.size.note) || '',
           bodyKB: Math.round(m.bodyBytes / 1024), trimmed: m.trimmed || [] };
}

// ── 週五 15:00 提醒信 ──
function buildReminderMail_() {
  var mc = getMailConfig_();
  var range = reportRange_();
  var sched = mailSchedule_();          // 下次自動寄出的星期／整點
  var photos = mc.photos || [];
  var kpi = mc.kpi;
  var fmt = function(iso) { try { return Utilities.formatDate(new Date(iso), MAIL_TZ, 'yyyy-MM-dd HH:mm'); } catch(e) { return iso || ''; } };
  var fresh = photos.filter(function(p){ return !(mc.lastSentAt && p.uploadedAt && p.uploadedAt <= mc.lastSentAt); });
  var lastPhoto = fresh.length ? fresh.map(function(p){ return p.uploadedAt || ''; }).sort().pop() : '';
  var stale = !fresh.length; // 本週還沒有新照片
  var kpiStale = kpi && mc.lastSentAt && kpi.uploadedAt && kpi.uploadedAt < mc.lastSentAt;
  var row = function(icon, zh, en, ok, note) {
    return '<tr><td width="34" valign="top" style="padding:10px 0;border-top:1px solid #e5e9ef;font-size:18px;">' + icon + '</td>' +
      '<td valign="top" style="padding:10px 0;border-top:1px solid #e5e9ef;">' + trkP_(zh, 'font-size:14px;font-weight:bold;color:#0f172a;') + trkP_(en, 'font-size:11px;color:#94a3b8;margin-top:2px;') + '</td>' +
      '<td valign="top" align="right" style="padding:10px 0;border-top:1px solid #e5e9ef;white-space:nowrap;">' +
        trkP_(ok ? '✅ ' + note : '⚠️ ' + note, 'font-size:12px;font-weight:bold;color:' + (ok ? '#15803d' : '#b45309') + ';') + '</td></tr>';
  };
  var btn = function(url, text, color) {
    return '<table cellpadding="0" cellspacing="0" border="0" align="center" style="margin:0 6px 8px;"><tr><td bgcolor="' + color + '" align="center" style="background-color:' + color + ';padding:12px 26px;">' +
      '<a href="' + url + '" style="color:#ffffff;font-size:14px;font-weight:bold;text-decoration:none;display:inline-block;' + TRK_FONT + '">' + text + '</a></td></tr></table>';
  };
  var html =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>週報更新提醒</title>' +
    '<!--[if mso]><style>table,td,p,a,span,div{font-family:\'Microsoft JhengHei\',\'Segoe UI\',Arial,sans-serif !important;mso-fareast-font-family:\'Microsoft JhengHei\' !important;}</style><![endif]-->' +
    '</head><body style="margin:0;padding:0;background-color:#edf1f5;">' +
    '<table width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#edf1f5"><tr><td align="center" style="padding:24px 12px;">' +
    '<!--[if mso]><table width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->' +
    '<table width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background-color:#ffffff;border:1px solid #d3dbe4;">' +
    '<tr><td bgcolor="#0b1f33" style="background-color:#0b1f33;padding:22px 28px;">' +
      '<img src="cid:logo" width="110" height="38" alt="NMDC Energy" style="display:block;border:0;width:110px;height:38px;">' +
      trkP_('ENVIRONMENTAL E-SYSTEM', 'font-size:10px;letter-spacing:2.5px;color:#7fa6cf;margin-top:8px;') +
      trkP_('📸 週報更新提醒', 'font-size:22px;font-weight:bold;color:#ffffff;margin-top:6px;') +
      trkP_('Weekly report update reminder', 'font-size:13px;color:#86efac;margin-top:2px;') +
    '</td></tr>' +
    '<tr><td bgcolor="#f59e0b" style="background-color:#f59e0b;font-size:0;line-height:0;height:5px;">&nbsp;</td></tr>' +
    '<tr><td bgcolor="#fffbeb" style="background-color:#fffbeb;border-left:6px solid #f59e0b;padding:14px 28px;">' +
      trkP_('下' + sched.zh + ' 將自動寄出 <b>ENV WEEKLY REPORT (' + range.from + '~' + range.to + ')</b>', 'font-size:14px;color:#78350f;') +
      trkP_('請在下' + sched.zh + ' 之前更新本週的現場照片。改善單 KPI 總結圖會自動處理，不用手動匯出。', 'font-size:13px;color:#92400e;margin-top:4px;') +
      trkP_('The report will be sent automatically next ' + sched.en + '. Please update this week\'s site photos before then; the KPI summary image is generated automatically.', 'font-size:11px;color:#a16207;margin-top:4px;') +
    '</td></tr>' +
    '<tr><td style="padding:14px 28px 6px;">' +
      '<table width="100%" cellpadding="0" cellspacing="0" border="0">' +
      row('📷', '現場照片 Site photos', fresh.length ? '本週已上傳 ' + fresh.length + ' 張，最後更新 ' + fmt(lastPhoto) : '本週尚未上傳照片（上週的已封存，不會重複寄出）', !stale, fresh.length ? fresh.length + ' 張' : '尚無照片') +
      row('📊', 'KPI 總結圖 KPI summary image', kpi && !kpiStale ? '已同步 ' + fmt(kpi.uploadedAt) + (kpi.source === 'auto' ? '（改善單系統自動匯出）' : kpi.source === 'slides' ? '（系統產生）' : '（手動上傳）') : '本週尚未同步，寄出時會由系統依最新資料自動產生', true, kpi && !kpiStale ? '已同步' : '自動') +
      row('📋', '追蹤事項與改善單 Tracker & notices', '寄出時會自動抓取最新資料，不用手動整理', true, '自動') +
      '</table></td></tr>' +
    '<tr><td align="center" style="padding:16px 28px 8px;">' +
      '<table cellpadding="0" cellspacing="0" border="0" align="center"><tr>' +
        '<td>' + btn(SYSTEM_URL + '?weekly=1', '📧 開啟週報設定（更新照片）', '#16a34a') + '</td>' +
        '<td>' + btn(NCR_SYSTEM_URL, '📊 改善單系統 → 匯出總結', '#ea580c') + '</td>' +
      '</tr></table>' +
      trkP_('改善單系統只要開啟儀表板就會自動把 KPI 總結圖同步到週報；本週沒開過也沒關係，寄出時系統會自己畫一張。', 'font-size:11px;color:#94a3b8;margin-top:6px;') +
    '</td></tr>' +
    '<tr><td bgcolor="#f8fafc" style="background-color:#f8fafc;border-top:1px solid #e5e9ef;padding:12px 28px;">' +
      trkP_('此提醒由 Environmental E-System 於每週五 15:00 自動寄出。可在「週報設定」關閉。', 'font-size:11px;color:#94a3b8;') +
    '</td></tr>' +
    '</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table></body></html>';
  return { subject: '【提醒】請更新週報照片與 KPI 總結圖 — ENV WEEKLY REPORT (' + range.from + '~' + range.to + ')', html: html, to: normalizeMails_(mc.reminderTo), enabled: mc.reminderEnabled };
}
function sendReminderMail_(force) {
  var mc = getMailConfig_();
  var src = force ? '手動' : '自動';
  var r;
  try {
    r = buildReminderMail_();
    if (!force && !r.enabled) { logMail_({ type: '提醒信', source: src, to: r.to, ok: false, note: '提醒信已停用' }); return { ok: false, error: '提醒信已停用' }; }
    if (!r.to) { logMail_({ type: '提醒信', source: src, to: '', ok: false, note: '尚未設定提醒收件者' }); return { ok: false, error: '尚未設定提醒收件者' }; }
    MailApp.sendEmail({ to: r.to, subject: r.subject, htmlBody: r.html, name: mc.senderName, inlineImages: { logo: nmdcLogoBlob_() } });
  } catch(err) {
    logMail_({ type: '提醒信', source: src, to: r ? r.to : mc.reminderTo, subject: r ? r.subject : '', ok: false, note: '寄送失敗：' + err.message });
    if (!force) alertSendFailure_('週五提醒信／自動', err.message, '收件者：' + ((r && r.to) || mc.reminderTo || '（未設定）'));
    throw err;
  }
  logMail_({ type: '提醒信', source: src, to: r.to, subject: r.subject, ok: true, note: '' });
  Logger.log('週報提醒已寄出 → ' + r.to);
  return { ok: true, to: r.to, subject: r.subject };
}

// ── 寄送紀錄（工作表 MailLog）＋ 退信檢查 ──
// 每次寄週報 / 測試信 / 提醒信（成功或失敗）都記一列；設定頁「⑤ 寄送紀錄」讀 ?action=mailLog。
// 退信檢查：到寄件帳號的 Gmail 收件匣找 postmaster / mailer-daemon 的退信，依主旨與時間對回該筆紀錄。
// 注意：GmailApp 需要「讀取 Gmail」授權，部署後請在編輯器執行一次 testMailLog() 完成授權，否則排程會因權限不足失敗。
var MAIL_LOG_HEAD = ['時間', '類型', '來源', '收件者', 'CC', '主旨', '結果', '說明', '退信檢查', '檢查時間'];
function getMailLogSheet_() {
  var ss = SpreadsheetApp.openById(SHEET_ID);
  var sh = ss.getSheetByName(MAIL_LOG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(MAIL_LOG_SHEET);
    sh.getRange(1, 1, 1, MAIL_LOG_HEAD.length).setValues([MAIL_LOG_HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}
function logMail_(e) {
  try {
    var sh = getMailLogSheet_();
    sh.appendRow([new Date().toISOString(), e.type || '', e.source || '', String(e.to || ''), String(e.cc || ''), String(e.subject || ''),
                  e.ok ? '成功' : '失敗', String(e.note || ''), '', '']);
    var n = sh.getLastRow();
    if (n > 1200) sh.deleteRows(2, n - 1200);   // 只留最近 1200 筆
  } catch(err) { Logger.log('寫入寄送紀錄失敗：' + err.message); }
}
function listMailLog_(limit) {
  var sh = getMailLogSheet_();
  var n = sh.getLastRow();
  var rows = [];
  if (n > 1) {
    var start = Math.max(2, n - limit + 1);
    var vals = sh.getRange(start, 1, n - start + 1, MAIL_LOG_HEAD.length).getValues();
    vals.forEach(function(v, i) {
      rows.push({ row: start + i, at: v[0] instanceof Date ? v[0].toISOString() : String(v[0] || ''), type: v[1], source: v[2], to: v[3], cc: v[4],
                  subject: v[5], ok: v[6] === '成功', note: v[7], bounce: String(v[8] || ''), bounceAt: v[9] instanceof Date ? v[9].toISOString() : String(v[9] || '') });
    });
  }
  var bounceCheck = { ok: true, checked: 0 };
  try { bounceCheck.checked = checkBounces_(sh, rows); }
  catch(err) {
    bounceCheck = { ok: false, error: err.message };
    Logger.log('退信檢查失敗：' + err.message);
  }
  rows.reverse();   // 新的在前
  rows.forEach(function(r) { r.bounceHint = r.bounce.indexOf('退信') === 0 ? explainBounce_(r.bounce) : ''; });
  return { ok: true, rows: rows, bounceCheck: bounceCheck, total: Math.max(0, n - 1) };
}
// 對「成功且退信欄還是空的」的紀錄找退信；沒找到且已寄出超過 15 分鐘 → 標「無退信」
function checkBounces_(sh, rows) {
  var now = Date.now();
  var pending = rows.filter(function(r) { return r.ok && !r.bounce && r.at && (now - new Date(r.at).getTime()) < 7 * 86400000; });
  if (!pending.length) return 0;
  var threads = GmailApp.search('(from:postmaster OR from:mailer-daemon OR subject:Undeliverable OR subject:"Delivery Status Notification") newer_than:8d', 0, 40);
  var bounces = [];
  threads.forEach(function(t) {
    t.getMessages().forEach(function(m) {
      var from = String(m.getFrom() || '').toLowerCase();
      var subj = String(m.getSubject() || '');
      if (!/postmaster|mailer-daemon/.test(from) && !/undeliverable|delivery status|failure/i.test(subj)) return;
      var body = '';
      try { body = String(m.getPlainBody() || '').slice(0, 4000); } catch(e) {}
      bounces.push({ date: m.getDate().getTime(), subject: subj, text: parseBounce_(body) });
    });
  });
  var keyOf = function(r) { return String(r.subject || '').replace(/^【測試】/, '').trim(); };
  var checked = 0;
  pending.forEach(function(r) {
    var sent = new Date(r.at).getTime();
    var key = keyOf(r);
    var hit = null;
    bounces.forEach(function(b) {
      if (!key || b.subject.indexOf(key) < 0) return;
      if (b.date < sent - 60000 || b.date > sent + 6 * 3600000) return;
      // 同主旨可能寄過好幾次：退信歸給「在退信之前、寄出時間最接近」的那一筆
      var later = rows.some(function(o) { var t = new Date(o.at).getTime(); return o.ok && keyOf(o) === key && t > sent && t <= b.date + 60000; });
      if (later) return;
      if (!hit || b.date < hit.date) hit = b;
    });
    var val = '';
    if (hit) val = '退信：' + hit.text;
    else if (now - sent > 15 * 60000) val = '無退信';
    if (val) {
      r.bounce = val; r.bounceAt = new Date().toISOString();
      sh.getRange(r.row, 9, 1, 2).setValues([[val, r.bounceAt]]);
      checked++;
    }
  });
  return checked;
}
function parseBounce_(body) {
  var text = body.replace(/\r/g, '');
  var m = text.match(/recipients or groups:\s*([\s\S]*?)\n\s*(Your message[^\n]*)/i);
  var addrs, reason;
  if (m) {
    addrs = (m[1].match(/[\w.+-]+@[\w.-]+\.\w+/g) || []);
    reason = m[2];
  } else {
    addrs = (text.slice(0, 1500).match(/[\w.+-]+@[\w.-]+\.\w+/g) || []).filter(function(a) { return !/postmaster|mailer-daemon|gmail\.com$/i.test(a); });
    var line = text.split('\n').map(function(x){ return x.trim(); }).filter(function(x) { return /couldn't be delivered|wasn't delivered|could not be delivered|rejected|not found|does not exist|5\.\d\.\d|550|blocked|full/i.test(x); })[0];
    reason = line || text.replace(/\s+/g, ' ').slice(0, 160);
  }
  reason = String(reason || '').replace(/\s+/g, ' ').trim();
  var cut = reason.indexOf('. ');
  if (cut > 30) reason = reason.slice(0, cut + 1);
  addrs = addrs.filter(function(a, i, arr) { return arr.indexOf(a) === i; }).slice(0, 5);
  return (addrs.length ? addrs.join(', ') : '（無法辨識收件者）') + (reason ? '｜' + reason.slice(0, 200) : '');
}
function explainBounce_(s) {
  if (/authenticated senders|restricted to/i.test(s)) return '這個群組只收公司內部（已驗證）寄件者，系統是用 Gmail 從外部寄，所以被群組擋掉；其他收件者不受影響。請 IT 在 Microsoft 365 該群組的「傳遞管理」開放「允許組織外部的寄件者」，或改填群組成員的個人信箱。';
  if (/not found|does not exist|couldn't be found|5\.1\.1|5\.1\.10|no such user|unknown/i.test(s)) return '收件者信箱不存在，請確認拼字。';
  if (/mailbox full|over quota|5\.2\.2/i.test(s)) return '收件者信箱已滿。';
  if (/spam|blocked|policy|5\.7\./i.test(s)) return '被對方郵件伺服器的安全／垃圾信政策拒收，請 IT 把寄件者加入白名單。';
  if (/size|too large|5\.3\.4/i.test(s)) return '信件太大被對方拒收（系統寄出前已自動把圖縮到 6MB 內，代表對方伺服器的上限更低）；請減少照片張數，或請 IT 調高收件大小上限。';
  return '';
}
// 編輯器手動執行：立刻對最近 30 筆做退信檢查（新增 Gmail 讀取權限後請先跑一次以完成授權）
function testMailLog() {
  var r = listMailLog_(30);
  Logger.log('退信檢查：' + JSON.stringify(r.bounceCheck) + '；共 ' + r.rows.length + ' 筆');
  r.rows.forEach(function(x){ Logger.log([x.at, x.type, x.source, x.ok ? '成功' : '失敗', x.to, x.bounce || '-', x.note].join(' | ')); });
  return r;
}

// ── 觸發器呼叫的函式 ──
// 週末自己先寄過同一份週報時，自動排程（預設週一 09:00，可在設定頁改）不要再寄第二遍。
// 判斷依據是「報告期間」而不是時間差：reportRange_() 以寄出日前一個完整的週一～週日為準，
// 所以週五～週日（甚至排程時間之前）手動寄的那封，期間和排程要寄的完全相同。
// 只有該期間的週五（含）之後寄的才算數 —— 週二補寄的那封只有一兩天資料，
// 不能拿來頂掉週一的完整週報。測試信不會寫 lastSentRange，所以不受影響；
// 「立即寄出」也不走這個檢查，想重寄幾次都可以。
function weeklySkipReason_(cfg) {
  cfg = cfg || readJsonCell_(MAIL_CFG_CELL) || {};   // getMailConfig_ 會把自己讀好的那份傳進來，省一次讀表
  if (!cfg.lastSentAt || !cfg.lastSentRange) return '';
  var range = reportRange_();
  if (cfg.lastSentRange !== range.fromIso + '~' + range.toIso) return '';
  var sentDay;
  try { sentDay = Utilities.formatDate(new Date(cfg.lastSentAt), MAIL_TZ, 'yyyy-MM-dd'); } catch(e) { return ''; }
  var sent = trkParse_(sentDay), mon = trkParse_(range.fromIso);
  if (!sent || !mon) return '';
  if (sent.getTime() < mon.getTime() + 4 * 86400000) return '';   // 早於該週週五 → 只是週中補寄
  return '報告期間 ' + range.label + ' 已於 ' + sentDay + ' ' + trkWeekdayZh_(sentDay) + ' 寄出';
}
function weeklyTrackerMail() {           // 每週一 09:00（或設定頁選的星期／整點）
  var r;
  var skip = weeklySkipReason_();
  if (skip) {
    var note = '略過：' + skip + '，自動排程不重複寄送';
    Logger.log('weeklyTrackerMail ' + note);
    logMail_({ type: '週報（略過）', source: '自動', to: '', cc: '', subject: '', ok: false, note: note });
    return { ok: false, skipped: true, error: skip };
  }
  // alertSendFailure_ 內部有旗標，sendTrackerMail_ 已經寄過警示信就不會重複寄；
  // 這裡再包一層是為了連「還沒進到 sendTrackerMail_ 就爆掉」（讀設定失敗等）也能通知到。
  try { r = sendTrackerMail_('', 'trigger'); }
  catch(err) { Logger.log('weeklyTrackerMail 失敗：' + err.message); alertSendFailure_('週報／自動排程', err.message, ''); return { ok: false, error: err.message }; }
  if (!r.ok) Logger.log('weeklyTrackerMail 未寄出：' + r.error);
  return r;
}
function fridayReportReminder() {        // 每週五 15:00
  var r;
  try { r = sendReminderMail_(false); }
  catch(err) { Logger.log('fridayReportReminder 失敗：' + err.message); alertSendFailure_('週五提醒信／自動排程', err.message, ''); return { ok: false, error: err.message }; }
  if (!r.ok) {
    Logger.log('fridayReportReminder 未寄出：' + r.error);
    if (!/停用/.test(String(r.error))) alertSendFailure_('週五提醒信／自動排程', r.error, '');
  }
  return r;
}

// 在編輯器手動執行一次即可（會先清掉舊的同名觸發器，可重複執行）
function setupTrackerMailTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'fridayReportReminder') ScriptApp.deleteTrigger(t);
  });
  var sched = installWeeklyTrigger_();       // 寄送時間讀已儲存的設定（預設週一 09:00）
  ScriptApp.newTrigger('fridayReportReminder').timeBased()
    .onWeekDay(ScriptApp.WeekDay.FRIDAY).atHour(15).nearMinute(0).inTimezone(MAIL_TZ).create();
  var msg = '✅ 已安裝觸發器：每' + sched.zh + ' 寄出 ENV WEEKLY REPORT、每週五 15:00 寄更新提醒（台北時間）';
  Logger.log(msg);
  return msg;
}
function listTrackerMailTriggers() {
  var s = ScriptApp.getProjectTriggers().map(function(t){ return t.getHandlerFunction() + ' / ' + t.getEventType(); }).join('\n');
  Logger.log(s || '（目前沒有任何觸發器）');
  return s;
}

// 在編輯器執行：檢查改善單資料抓得對不對（看執行紀錄）
function testNcrSource() {
  var r = getNcrOpenFromGas_(7);
  Logger.log('改善單總數 ' + r.total + '，未結案 ' + r.open + '，逾期或 7 天內到期 ' + r.records.length);
  r.records.forEach(function(x){ Logger.log(x.type + ' ' + x.number + ' | ' + x.deadline + ' | ' + trkDaysLabel_(x.daysLeft) + ' | ' + x.status + ' | ' + x.description); });
  return r;
}
// 在編輯器執行：寄一封週報測試信給自己（Apps Script 擁有者）
function testTrackerMailToMe() {
  return sendTrackerMail_(Session.getEffectiveUser().getEmail());
}
// 在編輯器執行：寄一封提醒信（給設定的提醒收件者）
function testReminderMail() {
  return sendReminderMail_(true);
}


// ═══════════════════════════════════════════════════════════════════════
//  📊 KPI 總結圖備援：排程寄信時若本週沒有從改善單系統同步過來的圖，
//     就由 Apps Script 用 Google Slides 依最新資料畫一張，匯出 PNG 當附件。
//     （改善單系統開啟儀表板時會自動在背景匯出並上傳，那張版型較精緻，優先使用）
// ═══════════════════════════════════════════════════════════════════════
var KPI_PROJECT_NAME = '通霄電廠二期更新改建計畫海底輸氣管線統包工程';
var KPI_PROJECT_EN   = 'Tongxiao Power Plant Phase II Subsea Gas Pipeline EPC Project';
var KPI_ITEM_EN = { '1': 'Exposed Area Control', '2': 'Site Entrance', '3': 'Vehicle Route', '4': 'Housekeeping', '5': 'Wastewater / Oil', '6': 'Contract Specs', '7': 'Good Practice' };
var KPI_DEFAULT_ITEMS = { '1': '裸露區域防制措施', '2': '工區出入口', '3': '車行路徑', '4': '整理整頓', '5': '廢水廢油處理', '6': '契約規範', '7': '優點' };
var KPI_PALETTE = ['#2563eb', '#f59e0b', '#10b981', '#ef4444', '#8b5cf6', '#06b6d4', '#f97316', '#ec4899'];
var KPI_FONT = 'Noto Sans TC';

function getNcrIndex_() {
  var resp = UrlFetchApp.fetch(NCR_GAS_URL + '?action=index&_=' + Date.now(), { muteHttpExceptions: true, followRedirects: true });
  if (resp.getResponseCode() !== 200) throw new Error('改善單 GAS 回應 HTTP ' + resp.getResponseCode());
  var data = JSON.parse(resp.getContentText());
  if (!data || !Array.isArray(data.records)) throw new Error(data && data.error ? data.error : '改善單資料格式不符');
  return data;
}

// 與改善單系統儀表板「全部期間」相同的統計方式
function kpiStats_(data) {
  var recs = data.records || [];
  var iopts = (data.config && data.config.itemOptions) || data.itemOptions || KPI_DEFAULT_ITEMS;
  var defsOf = function(r) { return (r.defects && r.defects.length) ? r.defects : [{ item: r.item || 1, description: r.description || '' }]; };
  var open = 0, closed = 0, totalDefects = 0, closedDefs = 0, map = {};
  recs.forEach(function(r) {
    if (!r) return;
    var ds = defsOf(r);
    if (r.status === 'Open') open++; else if (r.status === 'Closed') closed++;
    totalDefects += ds.length;
    if (r.status === 'Closed') closedDefs += ds.length;
    ds.forEach(function(d) {
      var k = String(d.item || 1);
      if (!map[k]) map[k] = { total: 0, open: 0, closed: 0 };
      map[k].total++;
      if (r.status === 'Open') map[k].open++; else map[k].closed++;
    });
  });
  var items = Object.keys(map).map(function(k) {
    return { k: k, name: iopts[k] || ('項目 ' + k), en: KPI_ITEM_EN[k] || ('Item ' + k), total: map[k].total, open: map[k].open, closed: map[k].closed };
  }).sort(function(a, b) { return b.total - a.total; });
  items.forEach(function(it, i) {
    it.color = KPI_PALETTE[i % KPI_PALETTE.length];
    it.pct = totalDefects ? Math.round(it.total / totalDefects * 100) : 0;
    it.closedPct = it.total ? Math.round(it.closed / it.total * 100) : 0;
  });
  return { recCount: recs.length, open: open, closed: closed, totalDefects: totalDefects, closedDefs: closedDefs,
           closeRate: totalDefects ? Math.round(closedDefs / totalDefects * 100) : 0, items: items };
}

// ── Slides 繪圖小工具（單位 pt，頁面 720 × 405） ──
function kpiRect_(slide, x, y, w, h, fill, rounded, border) {
  var s = slide.insertShape(rounded ? SlidesApp.ShapeType.ROUND_RECTANGLE : SlidesApp.ShapeType.RECTANGLE, x, y, w, h);
  if (fill) s.getFill().setSolidFill(fill); else s.getFill().setTransparent();
  if (border) s.getBorder().setWeight(0.75).getLineFill().setSolidFill(border); else s.getBorder().setTransparent();
  return s;
}
function kpiText_(slide, x, y, w, h, text, size, color, bold, align, valign) {
  // 文字方塊四邊預設有 7.2pt 內距，這裡把座標往外推，讓 x/y 就是文字實際位置
  var s = slide.insertTextBox(String(text), x - 7.2, y - 7.2, w + 14.4, h + 14.4);
  var tr = s.getText();
  var st = tr.getTextStyle();
  st.setFontFamily(KPI_FONT).setFontSize(size).setForegroundColor(color).setBold(!!bold);
  tr.getParagraphStyle().setParagraphAlignment(align || SlidesApp.ParagraphAlignment.START).setSpaceAbove(0).setSpaceBelow(0).setLineSpacing(100);
  s.setContentAlignment(valign || SlidesApp.ContentAlignment.TOP);
  try { s.getAutofit().setAutofitType(SlidesApp.AutofitType.NONE); } catch(e) {}
  return s;
}
function kpiDonutBlob_(items) {
  var dt = Charts.newDataTable().addColumn(Charts.ColumnType.STRING, '項目').addColumn(Charts.ColumnType.NUMBER, '件數');
  items.forEach(function(it) { dt.addRow([it.k, it.total]); });
  var chart = Charts.newPieChart().setDataTable(dt.build())
    .setOption('pieHole', 0.58).setOption('legend', { position: 'none' })
    .setOption('pieSliceText', 'percentage').setOption('pieSliceTextStyle', { color: '#ffffff', fontSize: 22, bold: true })
    .setOption('pieSliceBorderColor', '#ffffff').setOption('backgroundColor', 'transparent')
    .setOption('chartArea', { left: 8, top: 8, width: '90%', height: '90%' })
    .setColors(items.map(function(it) { return it.color; }))
    .setDimensions(520, 520).build();
  return chart.getBlob();
}

// 產生 KPI 圖 → 回傳 {blob, stats}
function buildKpiSlideImage_() {
  var data = getNcrIndex_();
  var st = kpiStats_(data);
  var today = trkTodayStr_();
  var pres = SlidesApp.create('ENV-KPI-temp-' + Date.now());
  var slide = pres.getSlides()[0];
  slide.getShapes().forEach(function(s) { try { s.remove(); } catch(e) {} });
  var W = 720, H = 405;
  var NAVY = '#0b1f33', TEXT = '#1e3a5f', MUTED = '#6b8299', LINE = '#dbe4ee', SOFT = '#f4f7fb';
  kpiRect_(slide, 0, 0, W, H, '#f6f8fb');

  // 頁首
  kpiRect_(slide, 0, 0, W, 58, NAVY);
  kpiRect_(slide, 0, 58, W, 3, '#16a34a');
  kpiRect_(slide, 14, 12, 34, 34, '#16a34a', true);
  kpiText_(slide, 14, 17, 34, 24, '≋', 18, '#ffffff', true, SlidesApp.ParagraphAlignment.CENTER);
  kpiText_(slide, 56, 8, 450, 20, KPI_PROJECT_NAME, 14, '#ffffff', true);
  kpiText_(slide, 56, 27, 450, 12, KPI_PROJECT_EN, 6.5, '#9fb8d3', false);
  kpiText_(slide, 56, 39, 450, 12, '環保改善缺失追蹤 KPI 總結  ·  ENVIRONMENTAL IMPROVEMENT DEFECT TRACKING · KPI SUMMARY', 6.5, '#8fb3d9', true);
  kpiRect_(slide, 596, 10, 110, 38, '#123456', true, '#2f5f8f');
  kpiText_(slide, 602, 13, 100, 10, '統計期間 · PERIOD', 5.5, '#8fb3d9', true, SlidesApp.ParagraphAlignment.CENTER);
  kpiText_(slide, 602, 23, 100, 14, '全部期間', 10, '#ffffff', true, SlidesApp.ParagraphAlignment.CENTER);
  kpiText_(slide, 602, 36, 100, 10, 'All Time', 6, '#c8d8ea', false, SlidesApp.ParagraphAlignment.CENTER);
  kpiText_(slide, 400, 44, 190, 10, '共 ' + st.recCount + ' 筆紀錄  |  產出日期 ' + today.replace(/-/g, '/') + '  |  NMDC Energy', 5.5, '#9fb8d3', false, SlidesApp.ParagraphAlignment.END);

  // 四個統計卡
  var cards = [
    { zh: '總缺失件數', en: 'TOTAL DEFECTS',    v: st.totalDefects, unit: '條 items',   sub: '累計缺失條數 · Cumulative defect items',           color: '#2563eb' },
    { zh: 'Open 未結',  en: 'NON-CONFORMANCES', v: st.open,         unit: '張 reports', sub: '待改善件數 · Pending non-conformance reports',   color: '#ef4444' },
    { zh: 'Closed 已結', en: 'CLOSED',          v: st.closed,       unit: '張 reports', sub: '已結缺失 ' + st.closedDefs + ' 條 · ' + st.closedDefs + ' defect items closed', color: '#16a34a' },
    { zh: '關單率',     en: 'CLOSURE RATE',     v: st.closeRate,    unit: '%',          sub: '以缺失件數計算 · Calculated by defect count',    color: '#16a34a' }
  ];
  var cw = (W - 28 - 30) / 4, ch = 74, cy = 72;
  cards.forEach(function(c, i) {
    var cx = 14 + i * (cw + 10);
    kpiRect_(slide, cx, cy, cw, ch, '#ffffff', false, LINE);
    kpiRect_(slide, cx, cy, cw, 3, c.color);
    kpiText_(slide, cx + 10, cy + 8, cw - 20, 12, c.zh, 8.5, TEXT, true);
    kpiText_(slide, cx + 10, cy + 19, cw - 20, 9, c.en, 5.5, MUTED, true);
    kpiText_(slide, cx + 10, cy + 27, 90, 30, String(c.v), 24, c.color, true);
    kpiText_(slide, cx + 10 + (String(c.v).length * 13.5) + 4, cy + 41, 60, 12, c.unit, 6.5, MUTED, false);
    kpiText_(slide, cx + 10, cy + 60, cw - 20, 9, c.sub, 5.2, MUTED, false);
  });

  // 左：分類統計
  var lx = 14, ly = 158, lw = 434, lh = 230;
  kpiRect_(slide, lx, ly, lw, lh, '#ffffff', false, LINE);
  kpiText_(slide, lx + 12, ly + 8, 300, 12, '環境缺失分類統計', 9, TEXT, true);
  kpiText_(slide, lx + 12, ly + 20, 300, 9, 'ENVIRONMENTAL DEFECT CATEGORY STATISTICS', 5.2, MUTED, true);
  kpiRect_(slide, lx + 12, ly + 31, lw - 24, 0.75, LINE);
  var items = st.items.slice(0, 8);
  var rowH = items.length ? Math.min(28, (lh - 40) / items.length) : 28;
  var maxTotal = Math.max.apply(null, items.map(function(it) { return it.total; }).concat([1]));
  items.forEach(function(it, i) {
    var ry = ly + 38 + i * rowH;
    kpiRect_(slide, lx + 12, ry + 2, 18, 18, it.color, true);
    kpiText_(slide, lx + 12, ry + 5, 18, 12, it.k, 8, '#ffffff', true, SlidesApp.ParagraphAlignment.CENTER);
    kpiText_(slide, lx + 38, ry, 200, 11, it.name, 7.5, TEXT, true);
    kpiText_(slide, lx + 38, ry + 10, 200, 8, it.en, 5, MUTED, false);
    kpiText_(slide, lx + 230, ry, 120, 9, '已結 ' + it.closed + ' 條  ' + it.closedPct + '%', 5.5, it.closedPct >= 90 ? '#16a34a' : '#b45309', true, SlidesApp.ParagraphAlignment.END);
    kpiText_(slide, lx + 230, ry + 8, 120, 8, it.closed + ' closed · ' + it.closedPct + '%', 4.8, MUTED, false, SlidesApp.ParagraphAlignment.END);
    kpiRect_(slide, lx + 38, ry + rowH - 7, 312, 3, '#e6ecf3', true);
    kpiRect_(slide, lx + 38, ry + rowH - 7, Math.max(6, 312 * it.total / maxTotal), 3, it.color, true);
    kpiText_(slide, lx + 356, ry - 1, 66, 16, String(it.total), 13, it.color, true, SlidesApp.ParagraphAlignment.END);
    kpiText_(slide, lx + 356, ry + 13, 66, 8, it.total + ' items', 4.8, MUTED, false, SlidesApp.ParagraphAlignment.END);
  });
  if (!items.length) kpiText_(slide, lx + 12, ly + 60, lw - 24, 20, '尚無資料 No data', 9, MUTED, false, SlidesApp.ParagraphAlignment.CENTER);

  // 右：圓餅分佈
  var rx = 458, ry0 = 158, rw = 248, rh = 230;
  kpiRect_(slide, rx, ry0, rw, rh, '#ffffff', false, LINE);
  kpiText_(slide, rx + 12, ry0 + 8, 200, 12, '缺失項目分佈', 9, TEXT, true);
  kpiText_(slide, rx + 12, ry0 + 20, 200, 9, 'DEFECT DISTRIBUTION BY CATEGORY', 5.2, MUTED, true);
  kpiRect_(slide, rx + 12, ry0 + 31, rw - 24, 0.75, LINE);
  if (items.length) {
    try {
      var img = slide.insertImage(kpiDonutBlob_(items));
      var ps = 112;
      img.setWidth(ps).setHeight(ps).setLeft(rx + (rw - ps) / 2).setTop(ry0 + 36);
      kpiRect_(slide, rx + rw / 2 - 26, ry0 + 36 + ps / 2 - 26, 52, 52, '#ffffff', false);
      kpiText_(slide, rx + rw / 2 - 30, ry0 + 36 + ps / 2 - 18, 60, 20, String(st.totalDefects), 16, TEXT, true, SlidesApp.ParagraphAlignment.CENTER);
      kpiText_(slide, rx + rw / 2 - 30, ry0 + 36 + ps / 2 + 3, 60, 8, '缺失件數', 5.5, MUTED, true, SlidesApp.ParagraphAlignment.CENTER);
    } catch(e) { Logger.log('圓餅圖產生失敗：' + e.message); }
    var gy = ry0 + 156, gcol = (rw - 24) / 2;
    items.forEach(function(it, i) {
      var gx = rx + 12 + (i % 2) * gcol, yy = gy + Math.floor(i / 2) * 17;
      if (yy > ry0 + rh - 14) return;
      kpiRect_(slide, gx, yy + 3, 7, 7, it.color, true);
      kpiText_(slide, gx + 10, yy, gcol - 40, 9, it.k + '. ' + it.name, 5.8, TEXT, true);
      kpiText_(slide, gx + 10, yy + 8, gcol - 40, 7, it.en, 4.5, MUTED, false);
      kpiText_(slide, gx + gcol - 36, yy, 30, 9, it.pct + '%', 6.5, it.color, true, SlidesApp.ParagraphAlignment.END);
      kpiText_(slide, gx + gcol - 36, yy + 8, 30, 7, it.total + ' 條', 4.5, MUTED, false, SlidesApp.ParagraphAlignment.END);
    });
  }

  // 頁尾
  kpiText_(slide, 14, 393, 300, 9, '環保改善缺失追蹤系統 · Environmental Improvement Defect Tracking System', 5, MUTED, false);
  kpiText_(slide, 406, 393, 300, 9, 'NMDC Energy  ·  產出日期 ' + today.replace(/-/g, '/') + '  ·  由 Environmental E-System 自動產生', 5, MUTED, false, SlidesApp.ParagraphAlignment.END);

  pres.saveAndClose();
  var presId = pres.getId();
  var pageId = slide.getObjectId();
  var blob = null, err = '';
  try {
    var url = 'https://docs.google.com/presentation/d/' + presId + '/export/png?id=' + presId + '&pageid=' + pageId;
    var resp = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }, muteHttpExceptions: true, followRedirects: true });
    if (resp.getResponseCode() === 200 && (resp.getBlob().getContentType() || '').indexOf('image') >= 0) blob = resp.getBlob();
    else err = 'export HTTP ' + resp.getResponseCode();
  } catch(e) { err = e.message; }
  try { DriveApp.getFileById(presId).setTrashed(true); } catch(e) {}
  if (!blob) throw new Error('KPI 圖匯出失敗：' + err);
  blob.setName('KPI-summary-' + today + '.png');
  return { blob: blob, stats: st };
}

// 產生後存進週報設定（KPI_CELL），給設定頁「由系統產生」按鈕與排程備援共用
function makeKpiSlideAndStore_(source, previewOnly) {
  var r = buildKpiSlideImage_();
  var file = getWeeklyFolder_().createFile(r.blob);
  try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch(e) {}
  var cell = previewOnly ? KPI_PREVIEW_CELL : KPI_CELL;
  var old = readJsonCell_(cell);
  if (old && old.fileId) { try { DriveApp.getFileById(old.fileId).setTrashed(true); } catch(e) {} }
  var kpi = { fileId: file.getId(), url: bulImageUrl_(file.getId()), name: r.blob.getName(), uploadedAt: new Date().toISOString(), source: source || 'slides', size: r.blob.getBytes().length };
  getSheet().getRange(cell).setValue(JSON.stringify(kpi));
  return { ok: true, kpi: kpi, stats: r.stats };
}

// 在編輯器執行：產生一張 KPI 圖存到 Drive 週報資料夾，執行紀錄會印出網址，可直接開來看版型
function testKpiSlide() {
  var r = makeKpiSlideAndStore_('slides');
  Logger.log('KPI 圖已產生：' + r.kpi.url + '（總缺失 ' + r.stats.totalDefects + '，未結 ' + r.stats.open + '，已結 ' + r.stats.closed + '，關單率 ' + r.stats.closeRate + '%）');
  return r;
}
