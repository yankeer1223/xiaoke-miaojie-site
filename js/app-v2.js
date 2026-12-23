'use strict';

/* ================================================================
 * 小可秒记 · 核心逻辑（修复版 v2）
 * 模块一：统一快速入口（有金额→记账、无金额→顺手记）
 * 数据全部存本地 IndexedDB，不依赖网络
 *
 * 本文件与 js/app.js 的功能完全一致，只是把影响正常使用的 bug 修掉了：
 *  1. 删掉全部调试用 alert（原来打开页面/点一下都会弹窗）
 *  2. 首次初始化分类后回读数据库拿 id（原来第一次用编辑/删除分类是失效的）
 *  3. 删掉重复的 document 点击委托（原来删除分类会弹两次确认框）
 *  4. 「记为记账」不再把金额渲染成 undefined
 *  5. 待分类归类时丢掉旧 id（原来会覆盖掉 id 相同的账目）
 *  6. 列表里的用户输入统一转义，分类被改名/删除后有显示兜底
 *  7. 编辑/新增分类的撤销真正生效
 *  8. 切分类 chip 时保留用户已经改过的金额
 *  9. 默认分类用「一个事务里先数再写」的方式初始化，多标签页同时打开不会写重复
 * 10. 撤销只有一个"当前动作"，新动作一开始就作废旧撤销，避免撤错东西
 * ================================================================ */

/* ---------- 1. 小工具 ---------- */
const $ = (sel) => document.querySelector(sel);

/* 触摸设备上**绝对不要自动抢焦点**。
 *
 * 这是手机实测踩出来的：为了"连续记录"，保存后本来会把光标放回输入框，
 * 在电脑上没问题；在手机上这个 focus() 会立刻把键盘再唤起来，
 * 结果就是"点了对勾键盘也不收，一直在遮挡"。
 * 打开弹窗、点标签同理——一抢焦点就把下面的内容盖住。
 *
 * 所以在触摸设备上只做"选中"，让用户自己决定什么时候弹键盘。 */
function isTouchDevice() {
  try {
    if (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0) return true;
    if (typeof window !== 'undefined' && window.matchMedia) {
      return window.matchMedia('(hover: none)').matches;
    }
  } catch (e) { /* 环境不全就算了，当桌面处理 */ }
  return false;
}

function focusIfDesktop(el) {
  if (!el || isTouchDevice()) return;
  el.focus();
}

// 收键盘。点标签这类"明确的下一步动作"之前先收掉，
// 否则键盘还占着半屏，点完也看不到下面的东西。
function dismissKeyboard() {
  try {
    const el = document.activeElement;
    if (el && typeof el.blur === 'function' && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) el.blur();
  } catch (e) { /* 忽略 */ }
}

// 纯逻辑都在 js/core.js（浏览器里是 window.MiaojiaCore），这里只做转发。
// 放在前面加载，所以下面可以放心地直接把它的函数当本地函数用。
const Core = (typeof window !== 'undefined' && window.MiaojiaCore) ? window.MiaojiaCore : null;
if (!Core) throw new Error('js/core.js 没加载成功，检查一下 index.html 里 <script> 的顺序');

const { escapeHtml, fmtTime, fmtAmount, dayKey, groupBy, UNKNOWN_CAT } = Core;

// 带上当前分类表的转发：调用处写法保持和以前完全一致
const matchCategory = (text, type) => Core.matchCategory(text, CATEGORIES, type);
const catSortIndex = (name, type) => Core.catSortIndex(name, type, CATEGORIES);
const sortByMode = (list, mode, type, catOf) => Core.sortByMode(list, mode, type, CATEGORIES, catOf);
const fmtDayLabel = (ts) => Core.fmtDayLabel(ts);
const inRange = (ts, range, nowTs) => Core.inRange(ts, range, nowTs);

// 本机偏好（排序 / 筛选 / 折叠记忆 / 提醒开关）统一走 core 里的偏好模块，
// 键名沿用老的，老用户的设置不会丢。声明要放在 state 之前，state 初始化时会读。
function safeStorage() {
  try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; }
}
const prefs = Core.createPrefs(safeStorage());

// 明细页把原来的「记账 / 顺手记」两个列表合成了一个，排序偏好合并成一份。
// 筛选改为按子类型在内存中分别保存，冷启动固定回到各类型默认值。
if (!prefs.hasSort('detail')) prefs.setSort('detail', prefs.getSort('bills'));

/* ---------- 列表行的小图标 ----------
 * 以前每行挂两个「编辑」「删除」文字按钮，一屏全是字。现在换成图标按钮：
 * 功能、class 名、data-id、事件委托全部不变，只是画法变了。 */
const SVG_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L18.4 9.6a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5 17.5 10.5"/></svg>';
const SVG_TRASH = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14"/><path d="M9.5 7V5.4A1.4 1.4 0 0 1 10.9 4h2.2a1.4 1.4 0 0 1 1.4 1.4V7"/><path d="M6.6 7 7.4 19.1A1.6 1.6 0 0 0 9 20.6h6A1.6 1.6 0 0 0 16.6 19.1L17.4 7"/><path d="M10.5 10.8v6M13.5 10.8v6"/></svg>';
const SVG_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const SVG_EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.7 12s3.5-6 9.3-6 9.3 6 9.3 6-3.5 6-9.3 6-9.3-6-9.3-6z"/><circle cx="12" cy="12" r="2.7"/></svg>';
const SVG_EYE_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.7 12s3.5-6 9.3-6 9.3 6 9.3 6-3.5 6-9.3 6-9.3-6-9.3-6z"/><circle cx="12" cy="12" r="2.7"/><path d="m4 4 16 16"/></svg>';
const SVG_COPY = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="10.5" height="10.5" rx="2"/><path d="M15.5 8.5V6A1.5 1.5 0 0 0 14 4.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/></svg>';
const SVG_PIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 4.5h7l-.8 5 3.3 3.2v1.4H6v-1.4l3.3-3.2-.8-5z"/><path d="M12 14.1v5.4"/></svg>';
const SVG_CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
// 分组标题前面那个折叠箭头：展开时朝下，折叠时转 90° 朝右
const SVG_CARET = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.5 9.5 12 15 17.5 9.5"/></svg>';

// cls 里可以带 danger 之类的修饰类；aria-label 和 title 都写上，读屏和长按提示都能用
function iconBtn(cls, label, svg, id) {
  return `<button class="icon-btn ${cls}" data-id="${id}" aria-label="${label}" title="${label}">${svg}</button>`;
}

/* ---------- 2. 分类词表（记账 / 顺手记 两套，用户可编辑） ---------- */
// 记账默认分类（首次初始化时使用）
const DEFAULT_EXPENSE_CATEGORIES = [
  { name: '餐饮', icon: '🍜', keywords: ['咖啡', '奶茶', '饭', '餐', '外卖', '早餐', '午餐', '晚餐', '面', '火锅', '烧烤', '便利店', '小吃', '水果'], order: 1, type: 'expense' },
  { name: '交通', icon: '🚌', keywords: ['地铁', '公交', '打车', '滴滴', '出租', '高铁', '机票', '加油', '停车', '单车'], order: 2, type: 'expense' },
  { name: '购物', icon: '🛒', keywords: ['超市', '购物', '淘宝', '京东', '拼多多', '衣服', '鞋', '商场', '菜', '买'], order: 3, type: 'expense' },
  { name: '娱乐', icon: '🎬', keywords: ['电影', '游戏', '视频', '会员', '门票', '唱歌', '演出'], order: 4, type: 'expense' },
  { name: '居住', icon: '🏠', keywords: ['房租', '水电', '燃气', '物业', '宽带'], order: 5, type: 'expense' },
  { name: '医疗', icon: '💊', keywords: ['药', '医院', '挂号', '体检'], order: 6, type: 'expense' },
  { name: '其他', icon: '📦', keywords: [], order: 7, type: 'expense' },
];

/* 默认收入分类
 * 注意字段的含义：type 表示"属于记账那套还是顺手记那套"（这里都是记账套），
 * kind 才是收支（income / expense）。这样记账分类和顺手记分类的分法不受影响。 */
const DEFAULT_INCOME_CATEGORIES = [
  { name: '工资', icon: '💰', keywords: ['工资', '薪水', '月薪', '发薪', '薪资', '奖金'], order: 101, type: 'expense', kind: 'income' },
  { name: '红包', icon: '🧧', keywords: ['红包', '压岁钱', '礼金', '份子钱'], order: 102, type: 'expense', kind: 'income' },
  { name: '其他收入', icon: '📥', keywords: ['报销', '退款', '返现', '利息', '分红', '外快'], order: 103, type: 'expense', kind: 'income' },
];

// 顺手记默认分类的识别关键词（界面上不展示，输入时自动认分类用）
const NOTE_DEFAULT_KEYWORDS = {
  提醒: ['提醒', '记得', '别忘', '闹钟', '待办', '要做'],
};

// 顺手记默认分类
const DEFAULT_NOTE_CATEGORIES = [
  { name: '提醒', icon: '⏰', keywords: [...NOTE_DEFAULT_KEYWORDS['提醒']], order: 1, type: 'note' },
  { name: '其他', icon: '💡', keywords: [], order: 2, type: 'note' },
  // 清单：不是新体系，而是"点它就进清单编辑"的一个入口。
  // 注意——**一条记录是不是清单，看它有没有 items 字段，不看分类名**
  // （分类名可以改；「提醒」就是按名字认的，改名即失效，那个坑别再踩一遍）
  { name: '清单', icon: '📋', keywords: [], order: 3, type: 'note' },
];

// 「提醒」分类是按名字认的：分类改名后就不再触发提醒（已知限制）
const REMIND_CAT_NAME = '提醒';
// 「清单」入口用同一个做法：点它直接进清单编辑（形态仍由 items 决定）
const CHECKLIST_CAT_NAME = '清单';
const NOTE_SEEDED_KEY = 'miaojia-note-checklist-seeded';

// UNKNOWN_CAT 定义在 js/core.js，这里用的是上面解构出来的那一份（保持同一个对象引用）

/* 编辑分类时给出的常用图标
 * ----------------------------------------------------------------
 * 老版本是一坨 56 个平铺，光是吃喝就占了 8 个，剩下不少是「💡🔥🌟🎯📌」这种
 * 语义说不清的杂项，找图标全靠滑。现在改成：**按用途分组的标签页 + 一个网格**。
 *
 * 为什么用标签页而不是把 11 组竖着堆起来：
 * 手机弹窗里竖着堆，光 11 个组标题就要占掉约 370px，比可视区还高，
 * 加上图标一共要滚四屏多才能到底。横着一排标签点一下就切换，最多两行图标，
 * 不用滚。这也是 iOS / 各家输入法表情面板的通用做法。
 *
 * 选用的都是 Emoji 版本较老、iOS / Android 都不会缺字形的那些。
 * 找不到合适的就用手输 emoji，那个入口一直都在。
 *
 * v60：分组从 11 组收敛到 5 组。用户反馈"没必要分那么细，吃喝这类一个代表图标就够"，
 * 所以每组只留常用代表，不再铺满所有生活场景；细分场景靠下面的"按名称推荐"。 */
const ICON_GROUPS = [
  { name: '生活', icons: ['🍜', '🍚', '☕', '🧋', '🛒', '🏠', '💡', '🧾', '💊', '🏥', '👕', '💄'] },
  { name: '出行', icons: ['🚌', '🚇', '🚕', '🚗', '⛽', '🅿️', '🚲', '✈️', '🧳', '🏨'] },
  { name: '工作', icons: ['💼', '💻', '📝', '📚', '🎓', '✏️', '⏰', '📌', '✅', '📅', '🎯', '🔔'] },
  { name: '休闲', icons: ['🎬', '🎮', '🎵', '🎫', '⚽', '📷', '🎁', '🧧', '🎂', '❤️', '👪', '🐱'] },
  { name: '账务', icons: ['🔑', '🔒', '💳', '🏦', '💰', '📈', '💵', '📦', '🧩', '🌟', '🎨'] },
];

/* 按分类名称推荐图标：命中任一关键词就把这一组的图标排到最上面。
   关键词按用户真实的起名习惯写（母婴、待产、奶粉、尿布……都要能命中）。 */
const ICON_SUGGESTIONS = [
  { keys: ['母婴', '宝宝', '婴儿', '奶粉', '尿布', '育儿', '孕', '待产', '产后', '产检', '孩子'], icons: ['🍼', '👶', '🧸', '🛁', '🚼', '🧷'] },
  { keys: ['餐饮', '吃饭', '早餐', '午餐', '晚餐', '外卖', '美食', '餐厅', '饭', '食堂'], icons: ['🍜', '🍚', '🥡', '🍽️', '🥢'] },
  { keys: ['咖啡', '奶茶', '饮料', '茶'], icons: ['☕', '🧋', '🥤', '🍵'] },
  { keys: ['水果', '零食', '蛋糕', '甜品', '面包'], icons: ['🍎', '🍰', '🍪', '🍞'] },
  { keys: ['交通', '出行', '地铁', '公交', '打车', '加油', '停车', '单车'], icons: ['🚌', '🚇', '🚕', '🚗', '⛽', '🚲'] },
  { keys: ['旅行', '旅游', '机票', '酒店', '度假'], icons: ['✈️', '🧳', '🏨', '🗺️'] },
  { keys: ['购物', '超市', '淘宝', '衣服', '鞋', '化妆品', '护肤'], icons: ['🛒', '🛍️', '👕', '👟', '💄'] },
  { keys: ['房租', '居住', '水电', '物业', '家居', '家'], icons: ['🏠', '💡', '🔧', '🧾'] },
  { keys: ['医疗', '健康', '医院', '药', '看病', '体检'], icons: ['💊', '🏥', '🩺', '🦷'] },
  { keys: ['运动', '健身', '跑步', '瑜伽', '球'], icons: ['🏃', '🏋️', '🧘', '⚽'] },
  { keys: ['娱乐', '电影', '游戏', '音乐', '演出', '门票'], icons: ['🎬', '🎮', '🎵', '🎫'] },
  { keys: ['礼物', '红包', '人情', '生日', '家庭', '宠物', '猫', '狗'], icons: ['🎁', '🧧', '🎂', '👪', '🐱', '🐶'] },
  { keys: ['工资', '薪水', '奖金', '收入'], icons: ['💰', '💵', '🏦', '📈'] },
  { keys: ['理财', '投资', '基金', '股票', '存款', '利息'], icons: ['📈', '💹', '🏦', '💰'] },
  { keys: ['工作', '上班', '办公', '公司', '兼职'], icons: ['💼', '💻', '🏢'] },
  { keys: ['学习', '书', '课程', '教育', '考试', '培训'], icons: ['📚', '🎓', '✏️', '📝'] },
  { keys: ['提醒', '待办', '任务', '计划', '日程', '清单'], icons: ['⏰', '📌', '✅', '📅'] },
  { keys: ['密码', '账号', '账户', '银行卡', '信用卡', '账单', '还款'], icons: ['🔑', '🔒', '💳', '🏦'] },
  { keys: ['通讯', '话费', '流量', '网络', '宽带'], icons: ['📱', '📶', '💬'] },
  { keys: ['宠物', '猫', '狗'], icons: ['🐱', '🐶', '🐾'] },
  { keys: ['其他', '杂'], icons: ['📦', '🧩', '🌟'] },
];

// 当前选中的图标分组（只记在内存里，不落盘）
let activeIconGroup = 0;

// 当前图标落在哪一组，找不到就用第一组
function groupIndexOfIcon(icon) {
  const i = ICON_GROUPS.findIndex((g) => g.icons.indexOf(icon) >= 0);
  return i < 0 ? 0 : i;
}

// 运行时分类数据（从数据库加载）
let CATEGORIES = [];
let BOOKS = [];
let BOOK_BALANCES = new Map();

const DEFAULT_BOOK_NAME = '日常账本';
const BOOK_CURRENT_KEY = 'current-book-id';

function defaultBookRow() {
  return {
    id: Core.DEFAULT_BOOK_ID,
    name: DEFAULT_BOOK_NAME,
    order: 1,
    createdAt: 0,
  };
}

function normalizeBookRow(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id == null ? '' : raw.id).trim();
  if (!id) return null;
  return {
    id,
    name: String(raw.name == null ? '' : raw.name).trim()
      || (id === Core.DEFAULT_BOOK_ID ? DEFAULT_BOOK_NAME : '未命名账本'),
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : index + 1,
    createdAt: Math.max(0, Number(raw.createdAt) || 0),
  };
}

function normalizeBookRows(raw) {
  const map = new Map();
  (Array.isArray(raw) ? raw : []).forEach((row, i) => {
    const book = normalizeBookRow(row, i);
    if (book && !map.has(book.id)) map.set(book.id, book);
  });
  if (!map.has(Core.DEFAULT_BOOK_ID)) map.set(Core.DEFAULT_BOOK_ID, defaultBookRow());
  return Array.from(map.values()).sort((a, b) =>
    (a.order || 0) - (b.order || 0)
    || (a.createdAt || 0) - (b.createdAt || 0)
    || a.name.localeCompare(b.name, 'zh'));
}

function currentBook() {
  return BOOKS.find((b) => b.id === state.currentBookId)
    || BOOKS.find((b) => b.id === Core.DEFAULT_BOOK_ID)
    || BOOKS[0]
    || defaultBookRow();
}

function bookById(id) {
  const wanted = String(id == null ? '' : id).trim();
  if (!wanted) return null;
  return BOOKS.find((b) => b.id === wanted) || null;
}

function bookNameById(id) {
  const book = bookById(id);
  return book ? book.name : currentBook().name;
}

function bookEntries(rows, bookId = state.currentBookId) {
  return Core.filterBookEntries(rows, bookId);
}

function formatBookBalance(value) {
  const amount = Number(value) || 0;
  return `${amount < 0 ? '-' : ''}¥${fmtAmount(Math.abs(amount))}`;
}

// 统计页专用：1 万 / 1 亿起切换紧凑单位；明细、预算输入和账本余额仍用精确金额。
function formatStatAmount(value) {
  const amount = Number(value) || 0;
  return `${amount < 0 ? '-' : ''}¥${Core.fmtAmountCompact(Math.abs(amount))}`;
}

function syncBookBalanceLabels() {
  const balance = formatBookBalance(BOOK_BALANCES.get(state.currentBookId) || 0);
  document.querySelectorAll('[data-book-balance-label]').forEach((el) => {
    el.textContent = balance;
  });
}

function updateBookBalances(records) {
  BOOK_BALANCES = Core.bookBalances(records, BOOKS.map((book) => book.id));
  syncBookBalanceLabels();
  renderBookManageList();
  const sheet = $('#book-sheet');
  if (sheet && !sheet.classList.contains('hidden')) renderBookSheet();
  return BOOK_BALANCES;
}

async function loadBooks() {
  let raw = [];
  try {
    raw = await dbGetAll('books');
  } catch (e) {
    console.error('加载账本失败', e);
  }
  let rows = normalizeBookRows(raw);
  if (!Array.isArray(raw) || !raw.some((row) => row && row.id === Core.DEFAULT_BOOK_ID)) {
    const seed = defaultBookRow();
    await dbPut('books', seed);
    rows = normalizeBookRows([...rows, seed]);
  }
  BOOKS = rows;
  const wanted = Core.normalizeBookId(state.currentBookId || prefs.getValue(BOOK_CURRENT_KEY, Core.DEFAULT_BOOK_ID));
  state.currentBookId = BOOKS.some((b) => b.id === wanted) ? wanted : Core.DEFAULT_BOOK_ID;
  prefs.setValue(BOOK_CURRENT_KEY, state.currentBookId);
  syncBookSelectors();
  return BOOKS;
}

function syncBookSelectors() {
  const book = currentBook();
  document.querySelectorAll('[data-book-current-label]').forEach((el) => {
    el.textContent = book.name;
  });
  syncBookBalanceLabels();
  const search = $('#detail-search-input');
  if (search) search.placeholder = `搜索「${book.name}」的明细`;
  renderBookManageList();
}

function renderBookManageList() {
  const box = $('#book-manage-list');
  if (!box) return;
  box.innerHTML = BOOKS.map((book) => {
    const active = book.id === state.currentBookId;
    const balance = formatBookBalance(BOOK_BALANCES.get(book.id) || 0);
    const status = active ? '当前账本' : (book.id === Core.DEFAULT_BOOK_ID ? '默认账本' : '');
    const actions = `
      <button type="button" class="icon-btn" data-book-action="rename" data-book-id="${escapeHtml(book.id)}"
        aria-label="重命名${escapeHtml(book.name)}" title="重命名">${SVG_EDIT}</button>
      ${book.id === Core.DEFAULT_BOOK_ID ? '' : `
      <button type="button" class="icon-btn danger" data-book-action="delete" data-book-id="${escapeHtml(book.id)}"
        aria-label="删除${escapeHtml(book.name)}" title="删除">${SVG_TRASH}</button>`}`;
    return `<div class="book-manage-row${active ? ' active' : ''}" data-book-id="${escapeHtml(book.id)}">
      <button type="button" class="book-manage-main" data-book-action="select" data-book-id="${escapeHtml(book.id)}">
        <span class="book-manage-dot" aria-hidden="true"></span>
        <span class="book-manage-copy">
          <b>${escapeHtml(book.name)}</b>
          <small>${status ? `${status} · ` : ''}当前余额 ${escapeHtml(balance)}</small>
        </span>
      </button>
      <div class="book-manage-actions">${actions}</div>
    </div>`;
  }).join('');
}

// 按类型取分类：'expense' 记账 / 'note' 顺手记
function catsOfType(type) {
  return CATEGORIES.filter((c) => (c.type || 'expense') === type);
}

// 记账那套里，再按收支分：'expense' 支出 / 'income' 收入
function catsOfKind(kind) {
  return Core.catsOfKind(CATEGORIES, kind);
}

/* v62：二级分类。
   顶级分类（parent 为空）参与标签 / 筛选 / 统计；二级分类只挂在父分类下面，
   记录仍然存父分类名，额外存一个 subcategory。 */
function topCatsOfType(type) {
  return catsOfType(type).filter((c) => !c.parent);
}
function topCatsOfKind(kind) {
  return catsOfKind(kind).filter((c) => !c.parent);
}
function subcatsOf(parentName, type) {
  return CATEGORIES.filter((c) => (c.parent || '') === parentName
    && (!type || (c.type || 'expense') === type))
    .sort((a, b) => (a.order || 0) - (b.order || 0));
}

function isPasswordCategory(catOrName) {
  const cat = typeof catOrName === 'string'
    ? CATEGORIES.find((c) => c.name === catOrName && (c.type || 'expense') === 'note')
    : catOrName;
  return !!cat && cat.passwordForm === true;
}

// 密码分类由用户在分类管理里明确开启；不再按「密码」这个名字自动判断。
function passwordCategory() {
  return topCatsOfType('note').find((c) => c.passwordForm === true) || null;
}

// 从数据库加载分类；首次使用、或老数据缺 type 字段时自动补齐
async function loadCategories() {
  try {
    let cats = await dbGetAll('categories');
    // 空库 = 首次使用；有分类但没有 type = 老数据升级；
    // 支出那套或顺手记那套缺失也要补（比如升级过程中只先写进了收入分类）
    if (needsCategorySeed(cats)) {
      await dbSetupCategories();
      // 重新读一次，才能拿到数据库分配的 id（否则本次会话里编辑/删除是失效的）
      cats = await dbGetAll('categories');
    }
    // 补默认收入分类：**不走 DB 版本升级**（那条路太脆），靠一个本机标记只补一次。
    // 用户之后把收入分类全删了，标记还在，就不会又冒出来。
    if (prefs.getValue(INCOME_SEEDED_KEY, '') !== '1') {
      await dbSeedIncomeCategories();
      prefs.setValue(INCOME_SEEDED_KEY, '1');
      cats = await dbGetAll('categories');
    }
    // 补「清单」分类：**只补一次**（本机标记），不动 DB 版本。
    // 用户自己删掉之后不会再冒出来；如果他已经有个叫「清单」的分类，就跳过，不重复塞。
    if (prefs.getValue(NOTE_SEEDED_KEY, '') !== '1') {
      if (!cats.some((c) => c.type === 'note' && c.name === '清单')) {
        await saveCategory({ name: '清单', icon: '📋', keywords: [], order: 3, type: 'note' });
      }
      prefs.setValue(NOTE_SEEDED_KEY, '1');
      cats = await dbGetAll('categories');
    }
    // v182：系统自带「密码」分类退场。放在关键词补齐之前，
    // 这样旧「密码」分类离开后不会再被补上一次默认关键词。
    try {
      const migrated = await dbMigrateLegacyPasswordCategories();
      if (migrated && migrated.changed) cats = await dbGetAll('categories');
    } catch (e) {
      // 迁移是一笔原子事务；失败时保留旧分类，下次启动继续尝试，不拿默认分类覆盖用户数据。
      console.error('迁移旧密码分类失败', e);
    }
    // 老版本的顺手记分类没有关键词，补一次（关键词不在界面上展示，用户也不会自己去清空）
    if (cats.some((c) => c.type === 'note' && (c.keywords || []).length === 0 && NOTE_DEFAULT_KEYWORDS[c.name])) {
      await dbSeedNoteKeywords();
      cats = await dbGetAll('categories');
    }
    // 先按类型分组、再按 order，方便调试时一眼看清两套分类
    CATEGORIES = cats.slice().sort((a, b) => {
      const ta = a.type || 'expense';
      const tb = b.type || 'expense';
      if (ta !== tb) return ta === 'expense' ? -1 : 1;
      return (a.order || 0) - (b.order || 0);
    });
  } catch (e) {
    console.error('加载分类失败', e);
    CATEGORIES = [...DEFAULT_EXPENSE_CATEGORIES, ...DEFAULT_NOTE_CATEGORIES, ...DEFAULT_INCOME_CATEGORIES].map((c) => ({ ...c }));
  }
  return CATEGORIES;
}

// 需不需要补默认分类。注意**故意不检查"有没有收入分类"**——
// 用户如果把收入分类全删了，那是他的选择，不能每次进来又给他加回来
const INCOME_SEEDED_KEY = 'seeded-income-v1';

// 补默认收入分类（普通事务，不是版本升级；重名的不补）
function dbSeedIncomeCategories() {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction('categories', 'readwrite');
    const store = t.objectStore('categories');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const list = allReq.result || [];
      if (list.some((c) => c.kind === 'income')) return;
      const taken = new Set(list.map((c) => c.name));
      DEFAULT_INCOME_CATEGORIES.filter((c) => !taken.has(c.name)).forEach((c) => store.add({ ...c }));
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function needsCategorySeed(cats) {
  if (!cats.length) return true;
  if (cats.some((c) => !c.type)) return true;
  const isExpense = (c) => (c.type || 'expense') === 'expense' && (c.kind || 'expense') === 'expense';
  if (!cats.some(isExpense)) return true;
  if (!cats.some((c) => c.type === 'note')) return true;
  return false;
}

// 保存分类到数据库，返回这条分类的 id
async function saveCategory(cat) {
  let id = cat.id;
  if (id) {
    await dbPut('categories', cat);
  } else {
    id = await dbAdd('categories', cat);
  }
  await loadCategories();
  return id;
}

// 删除分类
async function deleteCategory(id) {
  await dbDelete('categories', id);
  await loadCategories();
}

/* 新增分类默认排在「其他 / 其他收入」之前（用户要求）。
   插进去之后把这一组重新编号成 1..n，避免小数 order 越积越乱。 */
async function placeCategoryBeforeOther(id, type, kind) {
  const siblings = (type === 'note' ? topCatsOfType('note') : topCatsOfKind(kind))
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0));
  const at = siblings.findIndex((c) => c.id === id);
  if (at < 0) return;
  const me = siblings.splice(at, 1)[0];
  const otherIdx = siblings.findIndex((c) => c.name === '其他' || c.name === '其他收入');
  if (otherIdx >= 0) siblings.splice(otherIdx, 0, me);
  else siblings.push(me);
  for (let i = 0; i < siblings.length; i++) {
    const c = siblings[i];
    const order = i + 1;
    if ((c.order || 0) !== order) await saveCategory({ ...c, order });
  }
}

/* ---------- 3. 自动学习（需要读写数据库，所以留在这一层） ---------- */
// 用户手动把某句话归到某个记账分类后，把这句备注记成该分类的关键词，
// 下次输入同样的词就自动认出来。关键词只在底层，界面上不展示。
// 真学了就返回 { category, keyword }，没学返回 null —— 撤销时用返回值精确回退
async function learnCategoryKeyword(remark, categoryName, autoCategoryName, type = 'expense') {
  if (!remark || !categoryName) return null;
  if (categoryName === UNKNOWN_CAT.name) return null;   // 「待分类」不学
  if (categoryName === autoCategoryName) return null;   // 系统本来就认对了，不用学

  const key = remark.replace(/[\s,，。.、!！?？;；:：/]/g, '');
  if (!key || key.length > 8) return null;              // 一整句太长，不适合当关键词

  const cat = topCatsOfType(type).find((c) => c.name === categoryName);
  if (!cat) return null;

  const keywords = cat.keywords || [];
  if (keywords.includes(key)) return null;              // 早就学过了

  await saveCategory({ ...cat, keywords: [...keywords, key] });
  return { category: cat.name, keyword: key, type };
}

// 撤销时把这次学到的关键词也撤掉
async function unlearnKeyword(learned) {
  if (!learned) return;
  const cat = topCatsOfType(learned.type || 'expense').find((c) => c.name === learned.category);
  if (!cat) return;
  await saveCategory({ ...cat, keywords: (cat.keywords || []).filter((k) => k !== learned.keyword) });
}

/* ---------- 4. IndexedDB（本地存储：records 账目 / notes 顺手记 / pending 老数据 / categories 分类） ---------- */
// pending 是旧版「待分类」用的表。概念取消了，表留着不动——
// 删表要升版本，而版本升级事务一旦卡住就是"页面全空"，代价太大。启动时会把里面的条目并进 records。
const DB_NAME = 'xiaoke-miaojia';
const STORES = ['records', 'notes', 'pending', 'categories', 'budgets', 'books'];

/* 打开数据库。
 *
 * 这里**故意不写死版本号**，因为踩过一个大坑：
 * 只要请求的版本号比现有库高，浏览器就要走一次"版本升级事务"。这个事务很脆——
 * 被别的连接占着会一直 blocked，中途出任何差错就整个回滚，而 openDB 既不会成功
 * 也不会失败，就一直挂着。结果就是 db 是 null、应用卡在启动那一步、页面上什么
 * 都不显示，看起来跟"数据全丢了"一模一样。
 *
 * 所以改成：先按现有版本打开（不触发任何升级）；只有真的缺表时才升一次版本去建表。
 * 新增字段（比如 kind）一律按"读的时候缺省当什么"来兼容，不再依赖版本升级去回填。
 */
let db = null;
let dbPromise = null;      // 打开数据库的 promise，渲染等它，不要直接读 db
const bootSteps = [];      // 启动过程记一笔，出错时一起显示，一眼看出卡在哪一步

function bootStep(s) {
  bootSteps.push(s);
}
bootStep('脚本已加载');

// 轻量启动计时：只留在内存里，诊断首屏慢在哪一步；不参与业务逻辑。
function markBootTiming(name) {
  try {
    const base = Number(window.__mjBootStartedAt) || performance.now();
    window.__mjBootTiming = window.__mjBootTiming || {};
    window.__mjBootTiming[name] = Math.round((performance.now() - base) * 10) / 10;
  } catch (err) { /* 环境不支持 performance 时忽略 */ }
}

function openDB() {
  if (dbPromise) return dbPromise;
  if (typeof indexedDB === 'undefined' || !indexedDB || !indexedDB.open) {
    throw new Error('这个浏览器没有可用的本地存储（IndexedDB）。'
      + (location.protocol === 'file:'
        ? '用 file:// 打开时有些浏览器会禁用它，改用本地服务器打开试试：'
          + '在终端跑 python3 -m http.server 8080，然后访问 http://localhost:8080'
        : ''));
  }
  dbPromise = new Promise((resolve, reject) => {
    const createStores = (d) => {
      STORES.forEach((name) => {
        if (!d.objectStoreNames.contains(name)) d.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
      });
    };
    // 超时保护：open 万一既不成功也不失败，至少能报出来，而不是无声无息
    const timer = setTimeout(() => {
      bootStep('打开数据库超时');
      reject(new Error('打开本地数据库超时（10 秒没反应）——浏览器这一层卡住了，不是数据没了。'
        + '先彻底关掉这个浏览器窗口（不是刷新），再重新打开 index.html。'
        + '还不行就打开同目录的 diag.html，它会告诉你是浏览器禁用了本地存储、还是这个库被卡住了。'));
    }, 10000);
    const done = (fn) => (arg) => { clearTimeout(timer); fn(arg); };

    // 第一步：不传版本号。库已存在就按现有版本打开，不触发升级；不存在就新建。
    bootStep('开始打开数据库');
    const req = indexedDB.open(DB_NAME);
    req.onupgradeneeded = (e) => { bootStep('升级事务开始（建表）'); createStores(e.target.result); };
    req.onblocked = () => { bootStep('被其它连接挡住了'); };
    req.onsuccess = done(() => {
      const d = req.result;
      bootStep('已打开，版本 v' + d.version);
      const missing = STORES.filter((name) => !d.objectStoreNames.contains(name));
      if (!missing.length) { db = d; resolve(db); return; }

      // 第二步：极老的库缺表，才升一次版本去补（只建表，不碰数据）
      bootStep('缺表：' + missing.join('/') + '，升版本补');
      const nextVersion = (d.version || 1) + 1;
      if (d.close) d.close();
      const up = indexedDB.open(DB_NAME, nextVersion);
      up.onupgradeneeded = (e) => createStores(e.target.result);
      up.onsuccess = done(() => { db = up.result; bootStep('建表完成'); resolve(db); });
      up.onerror = done(() => reject(up.error || new Error('建表失败')));
      up.onblocked = done(() => reject(new Error('数据库被其它标签页占着，请关掉其它打开本应用的页面再刷新')));
    });
    req.onerror = done(() => reject(req.error || new Error('打不开本地数据库')));
  });
  return dbPromise;
}

/* 所有读写都走这里：数据库还没打开就**等它**，而不是直接报错。
 * 之前是"没打开就抛异常"，结果用户早点一下明细就炸一个看不懂的错。 */
function withDb(fn) {
  const run = (d) => fn(d);
  if (db) return Promise.resolve().then(() => run(db));
  if (dbPromise) return dbPromise.then(run);
  return Promise.reject(new Error('本地数据库还没开始打开'));
}

let backupTrackingReady = false;

function dbAdd(store, obj) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readwrite');
    const req = t.objectStore(store).add(obj);
    req.onsuccess = () => {
      noteBackupMutation(store);
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  }));
}
function dbGetAll(store) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readonly');
    const req = t.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}
function dbCount(store) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readonly');
    const req = t.objectStore(store).count();
    req.onsuccess = () => resolve(Number(req.result) || 0);
    req.onerror = () => reject(req.error);
  }));
}
function dbDelete(store, id) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readwrite');
    const req = t.objectStore(store).delete(id);
    req.onsuccess = () => {
      noteBackupMutation(store);
      resolve();
    };
    req.onerror = () => reject(req.error);
  }));
}
function dbPut(store, obj) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readwrite');
    const req = t.objectStore(store).put(obj);
    req.onsuccess = () => {
      noteBackupMutation(store);
      resolve();
    };
    req.onerror = () => reject(req.error);
  }));
}
function dbClear(store) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, 'readwrite');
    const req = t.objectStore(store).clear();
    req.onsuccess = () => {
      noteBackupMutation(store);
      resolve();
    };
    req.onerror = () => reject(req.error);
  }));
}

function dbMoveBookAndDelete(bookId, targetId) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(['books', 'records'], 'readwrite');
    const books = t.objectStore('books');
    const records = t.objectStore('records');
    const recordReq = records.getAll();
    let recordRows = null;
    const apply = () => {
      if (!recordRows) return;
      recordRows.forEach((row) => {
        if (Core.recordBookId(row) === bookId) records.put({ ...row, bookId: targetId });
      });
      books.delete(bookId);
    };
    recordReq.onsuccess = () => { recordRows = recordReq.result || []; apply(); };
    t.oncomplete = () => {
      noteBackupMutation('books');
      resolve();
    };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

function dbRestoreBookSnapshot(book, recordRows) {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(['books', 'records'], 'readwrite');
    t.objectStore('books').put(book);
    (recordRows || []).forEach((row) => t.objectStore('records').put(row));
    t.oncomplete = () => {
      noteBackupMutation('books');
      resolve();
    };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// 分类初始化 / 升级：读和写放在同一个事务里
// 1) 空库：写入记账 + 顺手记两套默认分类
// 2) 老数据：把没有 type 的分类标成记账类，并补上顺手记默认分类
// 多标签页同时打开时事务是串行的，不会重复写入
function dbSetupCategories() {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction('categories', 'readwrite');
    const store = t.objectStore('categories');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const cats = allReq.result || [];
      // 老数据：补 type
      cats.filter((c) => !c.type).forEach((c) => store.put({ ...c, type: 'expense' }));
      const has = (fn) => cats.some(fn);
      // 各补各的：缺哪一套补哪一套，已经有的不动
      if (!has((c) => (c.type || 'expense') === 'expense' && (c.kind || 'expense') === 'expense')) {
        DEFAULT_EXPENSE_CATEGORIES.forEach((cat) => store.add({ ...cat, kind: 'expense' }));
      }
      // 还没有顺手记分类时补上默认的
      if (!has((c) => c.type === 'note')) {
        DEFAULT_NOTE_CATEGORIES.forEach((cat) => store.add({ ...cat }));
      }
      // 还没有收入分类时补上默认的三个（只在第一次需要补分类时做，
      // 用户之后把收入分类全删了不会又冒出来）
      if (!has((c) => c.kind === 'income')) {
        const taken = new Set(cats.map((c) => c.name));
        DEFAULT_INCOME_CATEGORIES.filter((c) => !taken.has(c.name)).forEach((cat) => store.add({ ...cat }));
      }
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// 给老数据里的顺手记默认分类补上识别关键词
function dbSeedNoteKeywords() {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction('categories', 'readwrite');
    const store = t.objectStore('categories');
    const allReq = store.getAll();
    allReq.onsuccess = () => {
      (allReq.result || []).forEach((c) => {
        const defaults = NOTE_DEFAULT_KEYWORDS[c.name];
        if (c.type === 'note' && defaults && (c.keywords || []).length === 0) {
          store.put({ ...c, keywords: [...defaults] });
        }
      });
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// 老用户的「密码」分类与其历史记录在同一笔事务里迁移：
// 有历史密码 → 自动建「我的密码」并把记录改归过去；没有 → 只删旧分类。
function dbMigrateLegacyPasswordCategories() {
  return withDb((d) => new Promise((resolve, reject) => {
    const t = d.transaction(['categories', 'notes'], 'readwrite');
    const catsStore = t.objectStore('categories');
    const notesStore = t.objectStore('notes');
    let result = { changed: false, movedNotes: 0 };

    const notesReq = notesStore.getAll();
    notesReq.onsuccess = () => {
      const notes = notesReq.result || [];
      const catsReq = catsStore.getAll();
      catsReq.onsuccess = () => {
        const cats = catsReq.result || [];
        const plan = Core.passwordCategoryMigrationPlan(cats, notes);
        if (!plan) return;

        if (plan.createCategory) catsStore.add({ ...plan.createCategory });
        plan.legacyCategoryIds.forEach((id) => {
          if (id != null) catsStore.delete(id);
        });
        const affected = new Set(plan.affectedNoteIds);
        notes.forEach((row) => {
          if (!affected.has(row.id)) return;
          notesStore.put({ ...row, category: plan.targetName });
        });
        result = { changed: true, movedNotes: plan.affectedNoteIds.length };
      };
    };

    t.oncomplete = () => {
      if (result.changed) {
        noteBackupMutation('categories');
        if (result.movedNotes) noteBackupMutation('notes');
      }
      resolve(result);
    };
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

/* ---------- 5. 页面状态 ---------- */
/* 明细页看哪一类，分两种来源（这段必须放在 state 之前，state 初始化就要用它）：
 *  1. 用户手动点过类型按钮 → 一直用他点的（存起来），直到他再记一笔新的
 *  2. 没手动点过 → 跟着"最近一条记录"走：刚记完一笔账，切到明细就是「记账」；
 *     刚记完一条顺手记，切过去就是「顺手记」。这就是默认值的来源。
 */
const DETAIL_TYPES = ['all', 'expense', 'income', 'notes'];

function isManualDetailType() {
  return DETAIL_TYPES.indexOf(prefs.getValue('detail-type', '')) >= 0;
}

// 上次手动选的类型；没选过就先给「记账」占位，进明细页时会按数据重算
function initialDetailType() {
  const v = prefs.getValue('detail-type', '');
  return DETAIL_TYPES.indexOf(v) >= 0 ? v : 'expense';
}

// 明细筛选里的空字符串代表“整个父分类”；
// 这个内部标记专门代表“父分类下没有选择子分类的记录”。
const NO_SUBCATEGORY_FILTER = '__none__';

const DETAIL_FILTER_DEFAULTS = {
  all: { range: 'all', day: 0, endDay: 0, category: '', subcategory: '', categoryGroup: [] },
  expense: { range: 'thisMonth', day: 0, endDay: 0, category: '', subcategory: '', categoryGroup: [] },
  income: { range: 'thisMonth', day: 0, endDay: 0, category: '', subcategory: '', categoryGroup: [] },
  notes: { range: 'all', day: 0, endDay: 0, category: '', subcategory: '', categoryGroup: [] },
};
const initialDetailTypeValue = initialDetailType();
const initialDetailFilter = DETAIL_FILTER_DEFAULTS[initialDetailTypeValue];

const state = {
  currentBookId: prefs.getValue(BOOK_CURRENT_KEY, Core.DEFAULT_BOOK_ID),
  cardBookId: null,
  editingBookId: Core.DEFAULT_BOOK_ID,
  bookPickerContext: 'global',
  bookModalEditingId: null,
  bookModalContext: 'mine',
  selectedCat: null, // 记账卡当前选中的分类
  selectedSubcat: '', // 记录卡当前选中的二级分类（空 = 不选）
  companionMood: 'idle', // 记录页小可猫当前表情
  cardKind: null,     // 当前展开的卡片是哪一类：'expense' | 'income' | 'note' | null
  editingCatId: null, // 当前编辑的分类ID
  editingCatType: null, // 当前编辑的分类属于哪一组（'expense' | 'note'）
  editingCatParent: '', // 编辑/新增的是哪个父分类下的二级分类（空 = 顶级）
  editingCatPassword: false, // 顺手记顶级分类是否启用密码存储模式
  editingRecordId: null,       // 当前编辑的记账条目ID
  editingRecordCategory: null, // 编辑弹窗里选中的分类
  editingRecordKind: 'expense', // 编辑弹窗当前只展示原记录的收支分类
  editingRecordSubcat: '',     // 编辑弹窗里选中的二级分类
  editingStore: null,          // 编辑中的条目在哪个表（现在只有 'records'）
  editDate: 0,                 // 编辑已有条目时选中的自然日；保存时保留原记录时分秒
  cardShape: null,
  recordGroup: 'expense', // 记录页子 tab：'expense' | 'income' | 'notes'
  amountExpr: '',       // 自绘键盘正在输入的金额表达式（如 32+18）
  budgetPreviewContext: null, // 支出卡当前月的预算上下文（打开卡片时读取一次）
  budgetPreviewToken: 0,
  newSubcatCandidate: '', // 备注可新建的子分类名称；空 = 当前没有候选
  useNewSubcategory: false, // 用户是否主动点了「设为子分类」
  noteChecklist: false, // 顺手记卡是不是在【清单模式】
  ckDraft: null,        // 清单模式里正在编辑的项目列表（保存时才写库）             // 当前卡片长什么样：'expense' | 'income' | 'note' | 'remind'
  recordDate: 0,         // 新记录归属的自然日（0 = 尚未打开卡片）
  editingNoteId: null,         // 当前编辑的顺手记ID
  expandedNoteId: null,        // 明细里当前行内展开的顺手记ID
  editingNoteCategory: null,   // 顺手记编辑弹窗里选中的分类
  editingNoteSubcat: '',       // 顺手记编辑弹窗里选中的二级分类
  editingPasswordId: null,     // 密码编辑弹窗里的记录 ID
  // 明细页看哪一类：'expense' | 'income' | 'notes'
  // （条目上的 kind:'bills' 是另一回事，表示它来自 records 表）
  detailType: initialDetailTypeValue,
  detailTypeManual: isManualDetailType(), // 用户是否手动点过类型按钮
  detailFilters: {
    all: { ...DETAIL_FILTER_DEFAULTS.all },
    expense: { ...DETAIL_FILTER_DEFAULTS.expense },
    income: { ...DETAIL_FILTER_DEFAULTS.income },
    notes: { ...DETAIL_FILTER_DEFAULTS.notes },
  },
  detailRange: initialDetailFilter.range, // 冷启动：支出 / 收入本月，顺手记全部
  detailDay: initialDetailFilter.day,
  detailEndDay: initialDetailFilter.endDay,
  detailCategory: initialDetailFilter.category,
  detailSubcategory: initialDetailFilter.subcategory,
  detailCategoryGroup: [...initialDetailFilter.categoryGroup],
  detailSearch: '', // 当前明细类型 / 分类内的本地搜索
  searchMode: false,
  searchType: 'all',
  searchRange: 'all',
  searchDay: 0,
  searchEndDay: 0,
  searchCategory: '',
  // 统计页范围：本次会话第一次进入默认「本月」，之后离开再回来沿用上次范围
  statsRange: 'thisMonth',
  statsDay: 0, // statsRange='day' 时选中的本地当天 0 点
  statsEndDay: 0,
  statsCatType: prefs.getValue('stats-cat-type', 'expense') === 'income' ? 'income' : 'expense',
  statsExpandedCats: Object.create(null),
  statsBudgetOpen: Object.create(null),
};

let companionTimer = 0;

function storeActiveDetailFilter() {
  const type = state.detailType;
  if (!DETAIL_TYPES.includes(type)) return;
  state.detailFilters[type] = {
    range: state.detailRange,
    day: state.detailDay,
    endDay: state.detailEndDay,
    category: state.detailCategory || '',
    subcategory: state.detailSubcategory || '',
    categoryGroup: [...(state.detailCategoryGroup || [])],
  };
}

function loadStoredDetailFilter(type) {
  const filter = state.detailFilters[type] || DETAIL_FILTER_DEFAULTS[type];
  state.detailRange = filter.range;
  state.detailDay = filter.day || 0;
  state.detailEndDay = filter.endDay || 0;
  state.detailCategory = filter.category || '';
  state.detailSubcategory = filter.subcategory || '';
  state.detailCategoryGroup = [...(filter.categoryGroup || [])];
  state.detailSearch = '';
}

let bookDeleteDraft = null;

async function refreshBookDependentViews() {
  const active = document.querySelector('.page.active');
  const pageId = active && active.id;
  if (pageId === 'page-detail') await renderDetail();
  else if (pageId === 'page-stats') {
    await renderStats();
    const [billsAll, notesAll] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
    const bills = bookEntries(billsAll);
    const notes = notesAll;
    updateRecordCompanion(bills, notes);
    updateMineCounts(bills.length, notes.length);
  }
  else if (pageId === 'page-mine') await renderMine();
  else {
    const [billsAll, notesAll] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
    const bills = bookEntries(billsAll);
    const notes = notesAll;
    updateRecordCompanion(bills, notes);
    updateMineCounts(bills.length, notes.length);
  }
}

async function setCurrentBook(bookId) {
  const next = Core.normalizeBookId(bookId);
  if (!BOOKS.some((book) => book.id === next)) {
    showToast('这个账本不存在了，已切回日常账本', 'warning');
    return false;
  }
  state.currentBookId = next;
  prefs.setValue(BOOK_CURRENT_KEY, next);
  if (state.cardKind) {
    state.cardBookId = next;
    syncCardBookRow();
  }
  syncBookSelectors();
  await refreshBookDependentViews();
  playBookScopeTransition();
  return true;
}

let bookScopeAnimTimer = 0;
function playBookScopeTransition() {
  const page = document.querySelector('.page.active');
  if (!page) return;
  clearTimeout(bookScopeAnimTimer);
  page.classList.remove('book-scope-refresh');
  void page.offsetWidth;
  page.classList.add('book-scope-refresh');
  bookScopeAnimTimer = setTimeout(() => {
    page.classList.remove('book-scope-refresh');
  }, 230);
}

function bookPickerValue() {
  if (state.bookPickerContext === 'card') return state.cardBookId || state.currentBookId;
  if (state.bookPickerContext === 'edit') return state.editingBookId || state.currentBookId;
  return state.currentBookId;
}

function renderBookSheet() {
  const list = $('#book-sheet-list');
  if (!list) return;
  const selectedId = bookPickerValue();
  list.innerHTML = BOOKS.map((book) => {
    const selected = book.id === selectedId;
    const balance = formatBookBalance(BOOK_BALANCES.get(book.id) || 0);
    const prefix = book.id === Core.DEFAULT_BOOK_ID ? '默认账本 · ' : '';
    return `<button type="button" class="book-sheet-option${selected ? ' selected' : ''}"
      data-book-pick-id="${escapeHtml(book.id)}">
      <span class="book-sheet-option-icon" aria-hidden="true">📒</span>
      <span class="book-sheet-option-copy">
        <b>${escapeHtml(book.name)}</b>
        <small>${prefix}当前余额 ${escapeHtml(balance)}</small>
      </span>
      ${selected ? '<span class="book-sheet-check" aria-hidden="true">✓</span>' : ''}
    </button>`;
  }).join('');
}

function openBookSheet(context = 'global') {
  state.bookPickerContext = ['global', 'card', 'edit'].includes(context) ? context : 'global';
  const title = $('#book-sheet-title');
  if (title) {
    title.textContent = state.bookPickerContext === 'card'
      ? '这笔记到哪个账本'
      : (state.bookPickerContext === 'edit' ? '选择归属账本' : '切换账本');
  }
  renderBookSheet();
  $('#book-sheet').classList.remove('hidden');
}

function closeBookSheet() {
  const sheet = $('#book-sheet');
  if (sheet) sheet.classList.add('hidden');
}

async function chooseBookFromSheet(bookId) {
  const next = Core.normalizeBookId(bookId);
  if (!BOOKS.some((book) => book.id === next)) return;
  if (state.bookPickerContext === 'card') {
    state.cardBookId = next;
    syncCardBookRow();
    const cat = topCatsOfType('expense').find((c) => c.name === state.selectedCat);
    prepareBudgetPreview(cat, state.cardKind).catch(() => {});
    closeBookSheet();
    return;
  }
  if (state.bookPickerContext === 'edit') {
    state.editingBookId = next;
    syncEditBookRows();
    closeBookSheet();
    return;
  }
  closeBookSheet();
  await setCurrentBook(next);
}

function openBookModal(bookId = null, context = 'mine') {
  const book = bookId ? bookById(bookId) : null;
  state.bookModalEditingId = book ? book.id : null;
  state.bookModalContext = context || 'mine';
  $('#book-modal-title').textContent = book ? '重命名账本' : '新增账本';
  $('#book-name-input').value = book ? book.name : '';
  closeBookSheet();
  $('#book-modal').classList.remove('hidden');
  focusIfDesktop($('#book-name-input'));
}

function closeBookModal() {
  $('#book-modal').classList.add('hidden');
  state.bookModalEditingId = null;
  state.bookModalContext = 'mine';
}

async function saveBookFromModal() {
  const input = $('#book-name-input');
  const name = String(input.value || '').trim().replace(/\s+/g, ' ');
  if (!name) {
    showToast('请输入账本名称', 'warning');
    return;
  }
  if (name.length > 20) {
    showToast('账本名称最多 20 个字', 'warning');
    return;
  }
  const editingId = state.bookModalEditingId;
  const duplicate = BOOKS.find((book) => book.id !== editingId
    && book.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  if (duplicate) {
    showToast(`已经有「${duplicate.name}」这个账本了`, 'warning');
    return;
  }
  const context = state.bookModalContext || 'mine';
  let targetId = editingId;
  if (editingId) {
    const old = bookById(editingId);
    if (!old) { closeBookModal(); return; }
    await dbPut('books', { ...old, name, updatedAt: Date.now() });
    await loadBooks();
    closeBookModal();
    syncBookSelectors();
    await refreshBookDependentViews();
    showUndo(`已重命名为「${name}」`, null, { noUndo: true });
    return;
  }
  targetId = `book-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  const next = {
    id: targetId,
    name,
    order: BOOKS.reduce((max, book) => Math.max(max, Number(book.order) || 0), 0) + 1,
    createdAt: Date.now(),
  };
  await dbPut('books', next);
  await loadBooks();
  closeBookModal();
  if (context === 'card') {
    state.cardBookId = targetId;
    syncCardBookRow();
    prepareBudgetPreview(topCatsOfType('expense').find((c) => c.name === state.selectedCat), state.cardKind)
      .catch(() => {});
  } else if (context === 'edit') {
    state.editingBookId = targetId;
    syncEditBookRows();
  } else {
    await setCurrentBook(targetId);
  }
  syncBookSelectors();
  showUndo(`已新增账本「${name}」`, null, { noUndo: true });
}

function renderBookMoveTargets() {
  const box = $('#book-move-targets');
  const message = $('#book-move-message');
  const confirm = $('#book-move-confirm');
  if (!box || !message || !confirm || !bookDeleteDraft) return;
  const draft = bookDeleteDraft;
  const total = draft.records.length;
  message.textContent = `「${draft.book.name}」里还有 ${total} 条收支记录。`
    + '删除前先选择要把它们移到哪个账本：';
  box.innerHTML = BOOKS.filter((book) => book.id !== draft.book.id).map((book) => {
    const selected = draft.targetId === book.id;
    return `<button type="button" class="book-move-option${selected ? ' selected' : ''}"
      data-book-move-target="${escapeHtml(book.id)}">
      <span>📒</span><b>${escapeHtml(book.name)}</b>
      ${selected ? '<i aria-hidden="true">✓</i>' : ''}
    </button>`;
  }).join('');
  confirm.disabled = !draft.targetId;
}

function closeBookMoveModal() {
  $('#book-move-modal').classList.add('hidden');
  bookDeleteDraft = null;
}

async function requestDeleteBook(bookId) {
  const book = bookById(bookId);
  if (!book) return;
  if (book.id === Core.DEFAULT_BOOK_ID) {
    showToast('默认账本不能删除，可以重命名', 'info');
    return;
  }
  const records = bookEntries(await dbGetAll('records'), book.id);
  if (!records.length) {
    const yes = await appConfirm({
      title: `删除「${book.name}」？`,
      message: '这个账本里还没有记录，删除后可以在提示条里撤销。',
      confirmText: '删除',
      danger: true,
    });
    if (!yes) return;
    const wasCurrent = state.currentBookId === book.id;
    await dbDelete('books', book.id);
    await loadBooks();
    if (wasCurrent) await setCurrentBook(Core.DEFAULT_BOOK_ID);
    else await refreshBookDependentViews();
    showUndo(`已删除账本「${book.name}」`, async () => {
      await dbPut('books', book);
      await loadBooks();
      if (wasCurrent) await setCurrentBook(book.id);
      else await refreshBookDependentViews();
    });
    return;
  }
  bookDeleteDraft = { book, records, targetId: '' };
  renderBookMoveTargets();
  $('#book-move-modal').classList.remove('hidden');
}

async function confirmDeleteBookWithMove() {
  const draft = bookDeleteDraft;
  if (!draft || !draft.targetId) return;
  const target = bookById(draft.targetId);
  if (!target) return;
  const wasCurrent = state.currentBookId === draft.book.id;
  const movedCount = draft.records.length;
  closeBookMoveModal();
  try {
    await dbMoveBookAndDelete(draft.book.id, target.id);
    await loadBooks();
    if (wasCurrent) await setCurrentBook(target.id);
    else await refreshBookDependentViews();
    showUndo(`已删除「${draft.book.name}」，${movedCount} 条收支记录移到「${target.name}」`, async () => {
      await dbRestoreBookSnapshot(draft.book, draft.records);
      await loadBooks();
      if (wasCurrent) await setCurrentBook(draft.book.id);
      else await refreshBookDependentViews();
    }, { duration: 7000 });
  } catch (e) {
    console.error('删除账本失败', e);
    showToast('删除账本失败：' + (e && e.message ? e.message : '请稍后重试'), 'error', { duration: 5000 });
  }
}

function recordBookRowHtml() {
  return `<button type="button" id="record-book-open" class="record-date-row book-row">
      <span>归属账本</span>
      <span class="record-date-value"><b id="record-book-label">${escapeHtml(bookNameById(state.cardBookId || state.currentBookId))}</b><i>›</i></span>
    </button>`;
}

function syncCardBookRow() {
  const label = $('#record-book-label');
  if (label) label.textContent = bookNameById(state.cardBookId || state.currentBookId);
}

function syncEditBookRows() {
  const name = bookNameById(state.editingBookId || state.currentBookId);
  document.querySelectorAll('[data-edit-book-label]').forEach((el) => {
    el.textContent = name;
  });
}

// 最近一条记录属于哪一类（支出 / 收入 / 顺手记），都没有就默认支出
function latestEntryType(bills, notes) {
  let newest = { date: 0, kind: 'expense' };
  bills.forEach((r) => { if ((r.date || 0) > newest.date) newest = { date: r.date || 0, kind: r.kind }; });
  const newestNote = notes.reduce((m, n) => Math.max(m, n.date || 0), 0);
  if (newestNote > newest.date) return 'notes';
  return newest.kind === 'income' ? 'income' : 'expense';
}

// 刚记完一笔就把"手动选择"放开，让明细页跟着这条新记录走
function releaseDetailType() {
  state.detailTypeManual = false;
  prefs.setValue('detail-type', '');
}

/* ---------- 6. 记录页：点分类标签 → 卡片 ----------
 * 只有一条路：**点下面的分类标签，上面的卡片展开，填内容，保存。**
 *
 * 之前是两条路（点标签 / 打字），代价是用户要记住"打字时金额放最后"这条隐形规则，
 * 而且两个入口互相抢注意力——新用户看不懂基本都栽在这儿。
 * 现在只剩一条路，不需要任何解释。
 */
// 构建版本直接读 index.html 的 meta app-build，避免手动维护时漏改。
// 用途：手机上"改了但看着没变"十有八九是缓存，这个数字能一眼确认拿到的是哪一版。
const BUILD_VERSION = (() => {
  const meta = document.querySelector('meta[name="app-build"]');
  const build = meta ? Number(meta.content) : 0;
  return build ? `v${build}` : '本地版';
})();

const cardBox = $('#decision-card');
let pageScrollBeforeCard = 0; // 开弹层前的页面滚动位置
// 点卡片外面的遮罩 = 取消（和"再点一次标签"等价）
cardBox.addEventListener('click', (e) => {
  if (e.target.closest('#record-date-open')) {
    openRecordDateSheet();
    return;
  }
  if (e.target.closest('#record-book-open')) {
    openBookSheet('card');
    return;
  }
  if (e.target === cardBox) closeCard();
});
const RECORD_GROUP_KINDS = ['expense', 'income', 'note'];
const RECORD_GROUP_ORDER = ['expense', 'income', 'notes'];
const RECORD_CAROUSEL_GAP = 12;
let fitTimer = 0; // 「保存按钮被键盘盖住」那次补偿滚动的定时器（见 ensureSaveButtonVisible）

/* 把卡片"摆"到被点的那一组下面 —— 用 flex 的 order，**绝对不要去 appendChild 搬节点**。
   为什么：卡片里装着**正在聚焦的输入框**。用 appendChild 把卡片挪到另一个组时，
   浏览器会让那个输入框失焦 → 键盘收一下再弹起来 → iOS 跟着滚两次，
   真机上看到的就是"页面先上顶、再下落"（第 9.14 轮用户给的复现步骤：
   先点「居住」再点「工资」，跨组时最明显）。
   用 order 只是改变渲染顺序，节点原地不动，输入框一直保持聚焦，键盘纹丝不动。
   `.tag-rows` 本来就是 flex column，order 正好能用。 */
function placeCardAfter(kind) {
  const idx = RECORD_GROUP_KINDS.indexOf(kind);
  RECORD_GROUP_KINDS.forEach((k, i) => {
    const box = $('#tag-row-' + k);
    const group = box && box.parentNode;
    if (group && group.style) group.style.order = String(i * 10);
  });
  if (cardBox && cardBox.style) cardBox.style.order = String((idx < 0 ? 0 : idx) * 10 + 5);
}

// 关卡片，回到"只有标签"的状态
function closeCard() {
  dismissKeyboard(); // 存完 / 取消后把键盘收掉，别让它继续占着半屏
  document.body.classList.remove('card-sheet-open');
  cardBox.innerHTML = '';
  cardBox.classList.remove('no-anim');
  state.cardKind = null;
  state.cardShape = null;
  state.selectedCat = null;
  state.cardBookId = null;
  state.budgetPreviewContext = null;
  state.budgetPreviewToken += 1;
  state.newSubcatCandidate = '';
  state.useNewSubcategory = false;
  syncTagChips();
  // 还原页面滚动位置（弹层开着时 iOS 可能因为聚焦输入框滚动下面的页面）
  try {
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function'
        && Math.abs((window.scrollY || 0) - pageScrollBeforeCard) > 1) {
      window.scrollTo(0, pageScrollBeforeCard);
    }
  } catch (err) { /* 忽略 */ }
}

/* 卡片结构没变（同一组、同一种卡）时，不重建 DOM，只把内容清空。
   为什么值得单独写一段：重建 DOM 会把正在聚焦的输入框整个换掉 → 键盘收一下再弹起来 →
   页面跟着上下抖。复用之后，输入框始终是同一个，换分类时页面纹丝不动。 */
function clearCardFields(shape) {
  if (shape === 'note' || shape === 'remind') {
    const t = $('#note-text');
    if (t) t.value = '';
    const title = $('#note-title');
    if (title) title.value = '';
    if (shape === 'remind') setRemindValue(0);
    return;
  }
  if (shape === 'password') {
    const name = $('#password-name');
    const value = $('#password-value');
    if (name) name.value = '';
    if (value) {
      value.value = '';
      value.type = 'password';
    }
    const toggle = $('#password-toggle');
    if (toggle) toggle.textContent = '显示';
    return;
  }
  const a = $('#exp-amount');
  const r = $('#exp-remark');
  if (a) a.value = '';
  if (r) r.value = '';
  state.budgetPreviewContext = null;
  state.budgetPreviewToken += 1;
  const bp = $('#budget-preview');
  if (bp) {
    bp.classList.add('hidden');
    bp.textContent = '';
  }
  state.newSubcatCandidate = '';
  state.useNewSubcategory = false;
  syncNewSubcatAction();
  syncAmountWidth(a);
}

/* ★ 记录页不主动滚动页面（第 9.22 轮定稿）★
   用户实测反复确认：**我们滚一次 + iOS 滚一次 = 页面抖两下**，哪怕只点一个标签也会；
   而"事后补一下"同样会制造第二下位移。所以这里只有两条策略：

     1. **滚动全交给 iOS**：聚焦输入框后，系统会自己把它带进键盘上方的视野
        （**千万不要加 `focus({ preventScroll: true })`**——那会把系统这一步也拦掉，
         输入框直接被键盘压住，用户没法输入）
     2. **用 CSS 把输入框上方压矮**（约 105px）：iOS 在输入框上方只留约 110px，
        只要「大分类标题 + 分类标签」塞得下，它自己滚完就是我们要的构图

   要动这块之前，先读 `AGENTS.md` 里「点完分类之后，屏幕上应该看到什么」那一节，
   那里记着 9.6 → 9.22 踩过的全部坑。 */
function focusCardField() {
  // 记账卡用的是自绘键盘，**不聚焦任何输入框**（聚焦就会把系统键盘唤起来，两层键盘打架）。
  // 顺手记卡在手机 / 平板上也**不自动抢焦点**：否则卡片还没升起，系统键盘就跟着弹出，
  // iOS 的键盘工具栏会和输入卡叠在一起。用户点正文框时再由系统正常弹键盘。
  // 桌面端保留自动聚焦，减少鼠标操作；用 preventScroll 避免页面被额外滚动。
  if (state.cardKind !== 'note') return;
  if (isTouchDevice()) return;
  const el = state.noteChecklist ? $('#note-title') : $('#note-text');
  if (!el) return;
  try { el.focus({ preventScroll: true }); } catch (err) { el.focus(); }
  const keep = pageScrollBeforeCard;
  const restore = () => {
    try { if (Math.abs((window.scrollY || 0) - keep) > 1) window.scrollTo(0, keep); } catch (err) { /* 忽略 */ }
  };
  restore();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
  setTimeout(restore, 320);   // 键盘动画结束后再确认一次
}

/** 只要时分（按天分组时用：日期已经在分组标题里了） */
function hhmm(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ---------- 清单（顺手记的一种形态）----------
 * 数据：note.items = [{ text, done }]。有它就是清单，没有就是普通一句话。
 * **不加字段版本号**：老数据读的时候"没有 items 就是普通记录"，天然兼容。
 * 硬边界：清单只是"被反复编辑的一条记录"，不做截止日期 / 优先级 / 重复任务 / 协作。 */
function renderCardChecklist() {
  const box = $('#ck-items');
  if (!box || !state.ckDraft) return;
  box.innerHTML = '';
  state.ckDraft.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'ck-row';
    row.innerHTML = `<input type="checkbox" class="ck-box"${it.done ? ' checked' : ''}>
      <input type="text" class="ck-text" placeholder="要做什么" value="${escapeHtml(it.text)}">
      <button type="button" class="ck-del" aria-label="删除这一项">✕</button>`;
    if (it.done) row.classList.add('done');
    row.querySelector('.ck-box').addEventListener('change', (e) => {
      it.done = e.target.checked;
      row.classList.toggle('done', it.done);
    });
    row.querySelector('.ck-text').addEventListener('input', (e) => { it.text = e.target.value; });
    row.querySelector('.ck-del').addEventListener('click', () => { state.ckDraft.splice(i, 1); renderCardChecklist(); });
    box.appendChild(row);
  });
  // 「＋ 加一项」的监听**只在这里之外的 renderNoteCard 里绑一次**：
  // 原来写在这里（每次重绘都绑）→ 点一下会叠加多个监听 → 一次加出好几条（真机 bug）。
}

// 清单进度：进度环 + 数字 + 顶部底色（0% 粉 → 100% 薄荷绿）一起联动
function updateCkProgress(headSel, items) {
  const head = $(headSel);
  if (!head) return;
  // 只统计有内容的项目：末尾那行空输入不参与进度
  const list = (items || []).filter((x) => String(x.text || '').trim());
  const total = list.length;
  const done = list.filter((x) => x.done).length;
  const p = total ? done / total : 0;
  const C = 2 * Math.PI * 15;
  head.style.setProperty('--ck-p', String(p));
  const ring = head.querySelector('.ck-ring-fill');
  if (ring) {
    ring.style.strokeDasharray = String(C);
    ring.style.strokeDashoffset = String(C * (1 - p));
  }
  const num = head.querySelector('.ck-ring-num');
  if (num) num.textContent = `${done}/${total}`;
  const sub = head.querySelector('.ck-progress-sub');
  if (sub) sub.textContent = total ? (done === total ? '全部完成' : `还差 ${total - done} 项`) : '还没有项目';
  head.classList.toggle('done', total > 0 && done === total);
  const mascot = head.querySelector('.ck-mascot');
  if (mascot) mascot.classList.toggle('hidden', !(total > 0 && done === total));
}

/** 金额显示：把表达式原样显示（32+18），空的时候显示 0 */
function renderAmountView() {
  const view = $('#amount-view');
  if (view) view.textContent = state.amountExpr || '0';
  renderBudgetPreview();
}

/** 算表达式的值：只允许数字、小数点、加减号（**不用 eval**） */
function evalAmountExpr(expr) {
  if (!expr) return NaN;
  const parts = expr.match(/[+-]?[^+-]+/g);
  if (!parts) return NaN;
  let sum = 0;
  for (const p of parts) {
    const n = parseFloat(p);
    if (isNaN(n)) return NaN;
    sum += n;
  }
  return sum;
}

function budgetPreviewLine(label, metric) {
  if (!metric) return '';
  if (metric.over > 0) {
    return `${label}已用${metric.percent}%｜超¥${fmtAmount(metric.over)}`;
  }
  return `${label}已用${metric.percent}%｜剩¥${fmtAmount(metric.remaining)}`;
}

function renderBudgetPreview() {
  const el = $('#budget-preview');
  if (!el) return;
  const context = state.budgetPreviewContext;
  if (!context) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.classList.remove('hidden');
  const expr = state.amountExpr || '';
  const amount = expr ? evalAmountExpr(expr) : NaN;
  if (!expr || !Number.isFinite(amount) || amount < 0) {
    el.className = 'budget-preview budget-preview-placeholder';
    el.textContent = '输入金额后查看预算剩余';
    return;
  }
  const parts = [];
  const totalAfter = context.total
    ? Core.budgetMetric(context.total.spent + amount, context.total.budget)
    : null;
  const categoryAfter = context.category
    ? Core.budgetMetric(context.category.spent + amount, context.category.budget)
    : null;
  if (totalAfter) parts.push(budgetPreviewLine('总预算', totalAfter));
  if (categoryAfter) parts.push(budgetPreviewLine(context.category.name, categoryAfter));
  const level = [totalAfter, categoryAfter].some((m) => m && m.level === 'over')
    ? 'over'
    : ([totalAfter, categoryAfter].some((m) => m && m.level === 'warn') ? 'warn' : 'ok');
  el.className = `budget-preview level-${level}`;
  el.textContent = `记账后：${parts.join(' · ')}`;
}

async function prepareBudgetPreview(cat, kind) {
  const token = ++state.budgetPreviewToken;
  if (kind !== 'expense' || !cat) {
    state.budgetPreviewContext = null;
    renderBudgetPreview();
    return;
  }
  let budget = null;
  try {
    const bookId = Core.normalizeBookId(state.cardBookId || state.currentBookId);
    const [budgetDoc, records] = await Promise.all([
      getMonthlyBudget(bookId),
      dbGetAll('records').then((rows) => bookEntries(rows, bookId)),
    ]);
    budget = budgetDoc;
    if (token !== state.budgetPreviewToken) return;
    if (!budget) {
      state.budgetPreviewContext = null;
      renderBudgetPreview();
      return;
    }
    const progress = Core.monthlyBudgetProgress(
      records, CATEGORIES, budget, state.recordDate || Date.now()
    );
    const category = progress.categories.find((c) => c.categoryId === cat.id) || null;
    if (!progress.total && !category) {
      state.budgetPreviewContext = null;
      renderBudgetPreview();
      return;
    }
    state.budgetPreviewContext = {
      total: progress.total,
      category,
    };
    renderBudgetPreview();
  } catch (e) {
    console.warn('预算预览读取失败', e);
    if (token === state.budgetPreviewToken) {
      state.budgetPreviewContext = null;
      renderBudgetPreview();
    }
  }
}

/** 按「完成」：求值 → 写进 #exp-amount → 走原来的保存逻辑 */
function commitAmountExpr() {
  const expr = state.amountExpr;
  const val = evalAmountExpr(expr);
  if (isNaN(val)) {
    showToast('金额格式不对，检查一下', 'warning');
    return;
  }
  const el = $('#exp-amount');
  if (el) el.value = String(val);
  // 用过多步运算（有 + 或 -）时，先告诉用户算出来是多少，否则"32+18 存成 50"会让人懵
  // 把算式交给保存那条提示去显示（自己先弹会被保存时的"收起提示"覆盖掉，用户看不到）
  state.amountExprNote = /[+-]/.test(expr.slice(1)) ? `${expr} = ${val}` : '';
  submitExpenseCard();
}

// 支出卡和收入卡结构完全一样，只是标签和按钮文字不同 —— 就地改字，别重建
function updateBillCardTexts(shape) {
  const isIncome = shape === 'income';
  const tag = cardBox.querySelector ? cardBox.querySelector('.cat-kind-tag') : null;
  if (tag) {
    tag.className = 'cat-kind-tag ' + (isIncome ? 'income' : 'expense');
    tag.textContent = isIncome ? '收入' : '支出';
  }
}

// 记录页子 tab：切到哪一组就只显示哪一组；顺手记/记账的模板差别也由此显式区分
function syncRecordGroup() {
  const g = state.recordGroup || 'expense';
  // 明细页的类型值是 notes；记录页标签组的 data-kind 是 note（单数）——这里必须映射，
  // 否则"顺手记"整组都匹配不上，标签会整组消失（真机 bug）
  const boxKind = g === 'notes' ? 'note' : g;
  document.querySelectorAll('#record-switch .type-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.group === g);
  });
  document.querySelectorAll('.record-box .tag-group').forEach((el) => {
    const box = el.querySelector('.tag-row-box');
    const kind = box && box.dataset.kind;
    el.classList.toggle('active', kind === boxKind);
  });
  // 只保留在当前这次使用过程中；冷启动固定回到「支出」，不再把子 tab 写进本机偏好。
}

let subtabSwipeSuppress = false;

$('#record-switch').addEventListener('click', (e) => {
  if (subtabSwipeSuppress) {
    e.preventDefault();
    return;
  }
  const btn = e.target.closest('.type-btn');
  if (!btn) return;
  changeRecordGroup(btn.dataset.group, { animate: true });
});

let recordGroupAnimating = false;

function recordGroupElement(group) {
  const kind = group === 'notes' ? 'note' : group;
  return [...document.querySelectorAll('.record-box .tag-group')].find((el) => {
    const box = el.querySelector('.tag-row-box');
    return box && box.dataset.kind === kind;
  }) || null;
}

function recordCarouselElements() {
  const viewport = $('.record-groups-viewport');
  const track = $('.record-groups-track');
  if (!viewport || !track) return null;
  const groups = RECORD_GROUP_ORDER.map(recordGroupElement);
  if (groups.some((el) => !el)) return null;
  return { viewport, track, groups };
}

function recordCarouselStep(carousel) {
  return carousel.viewport.clientWidth + RECORD_CAROUSEL_GAP;
}

function setRecordTabIndicator(indexFloat, animate) {
  const indicator = $('.record-switch-indicator');
  const buttons = [...document.querySelectorAll('#record-switch .type-btn')];
  if (!indicator || buttons.length < 2) return;
  const first = buttons[0];
  const step = (buttons[buttons.length - 1].offsetLeft - first.offsetLeft) / (buttons.length - 1);
  const index = Math.max(0, Math.min(buttons.length - 1, indexFloat));
  indicator.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.2, 0.82, 0.2, 1), width 0.18s ease'
    : 'none';
  indicator.style.width = `${first.offsetWidth}px`;
  indicator.style.transform = `translate3d(${first.offsetLeft + index * step}px, 0, 0)`;
}

function setRecordCarouselOffset(px, animate) {
  const carousel = recordCarouselElements();
  if (!carousel) return;
  carousel.track.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.2, 0.82, 0.2, 1)'
    : 'none';
  carousel.track.style.transform = `translate3d(${px}px, 0, 0)`;
}

function syncRecordCarouselLayout(animate = false) {
  const carousel = recordCarouselElements();
  if (!carousel) return;
  const idx = Math.max(0, RECORD_GROUP_ORDER.indexOf(state.recordGroup));
  const width = carousel.viewport.clientWidth;
  if (!width) return;
  setRecordCarouselOffset(-idx * recordCarouselStep(carousel), animate);
  const target = carousel.groups[idx];
  carousel.viewport.style.transition = animate ? 'height 0.18s ease' : 'none';
  carousel.viewport.style.height = `${target.getBoundingClientRect().height}px`;
  setRecordTabIndicator(idx, animate);
}

function prepareRecordCarouselDrag(dx) {
  const carousel = recordCarouselElements();
  if (!carousel) return null;
  const idx = Math.max(0, RECORD_GROUP_ORDER.indexOf(state.recordGroup));
  const neighborIdx = dx < 0 ? idx + 1 : idx - 1;
  const currentH = carousel.groups[idx].getBoundingClientRect().height;
  const neighborH = neighborIdx >= 0 && neighborIdx < carousel.groups.length
    ? carousel.groups[neighborIdx].getBoundingClientRect().height
    : 0;
  const step = recordCarouselStep(carousel);
  const indicator = $('.record-switch-indicator');
  const buttons = [...document.querySelectorAll('#record-switch .type-btn')];
  const first = buttons[0];
  carousel.track.style.transition = 'none';
  carousel.viewport.style.transition = 'height 0.1s ease';
  carousel.viewport.style.height = `${Math.max(currentH, neighborH)}px`;
  if (indicator && first && buttons.length > 1) {
    const last = buttons[buttons.length - 1];
    indicator.style.transition = 'none';
    indicator.style.width = `${first.offsetWidth}px`;
    return {
      ...carousel,
      idx,
      step,
      indicator,
      buttons,
      firstLeft: first.offsetLeft,
      buttonStep: (last.offsetLeft - first.offsetLeft) / (buttons.length - 1),
    };
  }
  return { ...carousel, idx, step };
}

function moveRecordCarousel(dx, dragState) {
  if (!dragState) return;
  const { idx, step, track, indicator } = dragState;
  let move = dx;
  if ((idx === 0 && dx > 0) || (idx === RECORD_GROUP_ORDER.length - 1 && dx < 0)) {
    move = dx * 0.28;
  }
  track.style.transform = `translate3d(${-idx * step + move}px, 0, 0)`;
  if (indicator) {
    const index = Math.max(0, Math.min(2, idx - move / step));
    indicator.style.transform = `translate3d(${dragState.firstLeft + index * dragState.buttonStep}px, 0, 0)`;
  }
}

function settleRecordCarousel() {
  syncRecordCarouselLayout(true);
}

// 点顶部子 tab 或松手吸附都走这里。真实轨道直接滑到目标页。
function changeRecordGroup(nextGroup, { animate = false } = {}) {
  if (!RECORD_GROUP_ORDER.includes(nextGroup) || nextGroup === state.recordGroup) return;
  if (recordGroupAnimating) return;
  const reduceMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (state.cardKind) closeCard();
  state.recordGroup = nextGroup;
  syncRecordGroup();
  if (!animate || reduceMotion) {
    syncRecordCarouselLayout(false);
    return;
  }
  recordGroupAnimating = true;
  syncRecordCarouselLayout(true);
  setTimeout(() => {
    recordGroupAnimating = false;
  }, 290);
}

function activePageSwipeConfig() {
  if (document.querySelector('.modal:not(.hidden), .sheet:not(.hidden)')) return null;
  const page = document.querySelector('.page.active');
  if (!page) return null;
  if (page.id === 'page-record') {
    if (state.cardKind || recordGroupAnimating) return null;
    return { pageId: page.id, tagAware: true, carousel: 'record' };
  }
  if (page.id === 'page-detail') {
    return detailTypeAnimating ? null : { pageId: page.id, tagAware: false, carousel: 'detail' };
  }
  if (page.id === 'page-stats') {
    if (statsRangeAnimating || state.statsRange === 'day') return null;
    return { pageId: page.id, tagAware: false, carousel: 'stats' };
  }
  return null;
}

// 横向滑动切换子 tab。手机以 Touch Events 为主，避免 Pointer Events 被系统滚动吞掉。
// 记录页从标签开始的快速横滑也能切换；长按 400ms 后进入标签拖动时，手势让给排序。
function setupSubtabSwipe() {
  let gesture = null;

  document.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    const config = activePageSwipeConfig();
    if (!config) return;
    if (e.target.closest('input, textarea, select')) return;
    const touch = e.touches[0];
    gesture = {
      ...config,
      startedAt: performance.now(),
      startX: touch.clientX,
      startY: touch.clientY,
      dx: 0,
      axis: '',
      carouselStarted: false,
      carouselState: null,
      pendingDx: 0,
      moveRaf: 0,
    };
  }, { passive: true, capture: true });

  document.addEventListener('touchmove', (e) => {
    if (!gesture) return;
    if (gesture.tagAware && tagDrag) { gesture = null; return; }
    const touch = e.touches[0];
    if (!touch) return;
    const dx = touch.clientX - gesture.startX;
    const dy = touch.clientY - gesture.startY;
    if (!gesture.axis) {
      if (Math.abs(dx) < 10 && Math.abs(dy) < 10) return;
      gesture.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      if (gesture.axis === 'y') { gesture = null; return; }
    }
    if (gesture.axis !== 'x') return;
    e.preventDefault();
    gesture.dx = dx;
    if (gesture.carousel) {
      if (!gesture.carouselStarted) {
        gesture.carouselStarted = true;
        gesture.carouselState = gesture.carousel === 'detail'
          ? prepareDetailCarouselDrag(dx)
          : (gesture.carousel === 'stats'
            ? prepareStatsCarouselDrag(dx)
            : prepareRecordCarouselDrag(dx));
      }
    }
    gesture.pendingDx = dx;
    if (!gesture.moveRaf) {
      const active = gesture;
      active.moveRaf = requestAnimationFrame(() => {
        active.moveRaf = 0;
        if (active.carousel === 'detail') moveDetailCarousel(active.pendingDx, active.carouselState);
        else if (active.carousel === 'stats') moveStatsCarousel(active.pendingDx, active.carouselState);
        else moveRecordCarousel(active.pendingDx, active.carouselState);
      });
    }
  }, { passive: false, capture: true });

  const finish = () => {
    if (!gesture) return;
    const current = gesture;
    gesture = null;
    if (current.moveRaf) cancelAnimationFrame(current.moveRaf);
    if (current.axis !== 'x') return;
    const duration = Math.max(1, performance.now() - current.startedAt);
    const speed = Math.abs(current.dx) / duration;
    if (current.carousel === 'record') {
      moveRecordCarousel(current.dx, current.carouselState);
      const viewport = $('.record-groups-viewport');
      const width = viewport ? viewport.clientWidth : 390;
      const threshold = Math.max(42, Math.min(72, width * 0.18));
      const distance = Math.abs(current.dx);
      const shouldMove = distance >= threshold || (distance >= 40 && speed >= 0.5);
      const idx = RECORD_GROUP_ORDER.indexOf(state.recordGroup);
      const nextIdx = idx + (current.dx < 0 ? 1 : -1);
      if (Math.abs(current.dx) > 10) {
        subtabSwipeSuppress = true;
        setTimeout(() => { subtabSwipeSuppress = false; }, 80);
      }
      if (shouldMove && nextIdx >= 0 && nextIdx < RECORD_GROUP_ORDER.length) {
        changeRecordGroup(RECORD_GROUP_ORDER[nextIdx], { animate: true });
      } else {
        settleRecordCarousel();
      }
      return;
    }
    if (current.carousel === 'detail') {
      moveDetailCarousel(current.dx, current.carouselState);
      const viewport = $('#detail-carousel-viewport');
      const width = viewport ? viewport.clientWidth : 390;
      const threshold = Math.max(44, Math.min(78, width * 0.18));
      const distance = Math.abs(current.dx);
      const shouldMove = distance >= threshold || (distance >= 40 && speed >= 0.5);
      const idx = DETAIL_TYPE_ORDER.indexOf(state.detailType);
      const nextIdx = idx + (current.dx < 0 ? 1 : -1);
      if (Math.abs(current.dx) > 10) {
        subtabSwipeSuppress = true;
        setTimeout(() => { subtabSwipeSuppress = false; }, 80);
      }
      if (shouldMove && nextIdx >= 0 && nextIdx < DETAIL_TYPE_ORDER.length) {
        changeDetailType(DETAIL_TYPE_ORDER[nextIdx], { animate: true });
      } else {
        syncDetailCarouselLayout(true);
      }
      return;
    }
    if (current.carousel === 'stats') {
      moveStatsCarousel(current.dx, current.carouselState);
      const viewport = $('#stats-carousel-viewport');
      const width = viewport ? viewport.clientWidth : 390;
      const threshold = Math.max(44, Math.min(78, width * 0.18));
      const distance = Math.abs(current.dx);
      const shouldMove = distance >= threshold || (distance >= 40 && speed >= 0.5);
      const idx = STATS_RANGE_ORDER.indexOf(state.statsRange);
      const nextIdx = idx + (current.dx < 0 ? 1 : -1);
      if (Math.abs(current.dx) > 10) {
        subtabSwipeSuppress = true;
        setTimeout(() => { subtabSwipeSuppress = false; }, 80);
      }
      if (shouldMove && nextIdx >= 0 && nextIdx < STATS_RANGE_ORDER.length) {
        changeStatsRange(STATS_RANGE_ORDER[nextIdx], { animate: true });
      } else {
        syncStatsCarouselLayout(true);
      }
      return;
    }
  };

  document.addEventListener('touchend', finish, { capture: true });
  document.addEventListener('touchcancel', finish, { capture: true });
}

setupSubtabSwipe();

window.addEventListener('resize', () => {
  requestAnimationFrame(() => {
    syncRecordCarouselLayout(false);
    if ($('#page-stats').classList.contains('active')) syncStatsCarouselLayout(false);
  });
});

// 横滑切换后吃掉紧随其后的点击；否则从底部导航或某个按钮上起手时，
// 浏览器可能在 touchend 后又补发一次 click，覆盖刚完成的切换。
document.addEventListener('click', (e) => {
  if (!subtabSwipeSuppress) return;
  if (!e.target.closest('#page-record, #page-detail, #page-stats, .tab-bar')) return;
  e.preventDefault();
  e.stopPropagation();
}, true);

// 点标签：展开对应类型的卡片，分类已经选好
function openCard(kind, catName) {
  const list = kind === 'note' ? topCatsOfType('note') : topCatsOfType('expense');
  const cat = list.find((c) => c.name === catName);
  if (!cat) return;
  // 同一组里换分类（餐饮 → 交通）：位置不用动，也不该再播一次入场动画，
  // 否则每点一下整个界面都"抖"一下（用户反馈的"很不稳定"）。
  const sameGroup = state.cardKind === kind;
  const shape = kind === 'note'
    ? (catName === REMIND_CAT_NAME ? 'remind' : (isPasswordCategory(cat) ? 'password' : 'note'))
    : kind;
  const prev = state.cardShape;
  const isBill = shape === 'expense' || shape === 'income';
  const prevIsBill = prev === 'expense' || prev === 'income';
  /* 结构一样就复用现有输入框，只清空内容 —— **不要重建 DOM**：
     重建会让正在聚焦的输入框失焦 → 键盘收一下再弹 → iOS 跟着滚两次（"先上顶再下落"）。
     支出卡和收入卡结构相同（只是文字不同），也算"一样"，就地改字即可。 */
  const reuse = !!prev && (isBill ? prevIsBill : prev === shape);
  if (!prev) resetRecordDate();
  if (!prev || !bookById(state.cardBookId)) state.cardBookId = state.currentBookId;
  if (!bookById(state.cardBookId)) state.cardBookId = Core.DEFAULT_BOOK_ID;
  // 卡片本来就开着（换分类）→ 不播入场动画：只有"从没卡片到有卡片"才该滑进来
  cardBox.classList.toggle('no-anim', !!prev);
  state.cardKind = kind;
  state.selectedCat = catName;
  state.selectedSubcat = '';
  // 记录卡是底部弹层：打开期间藏掉固定底栏，否则没有键盘时「保存」会被导航压住。
  // 底栏本身就是 position: fixed，隐藏它不会改变页面高度，也不会触发重排。
  document.body.classList.add('card-sheet-open');
  // 开弹层前记下页面位置，关的时候还原 —— 这样"选分类"绝对不会让下面的页面动
  if (!state.cardKind) pageScrollBeforeCard = (typeof window !== 'undefined' && window.scrollY) || 0;
  // 点「清单」分类 → 卡片直接是清单编辑器；点别的顺手记分类 → 普通记录
  state.noteChecklist = (kind === 'note' && catName === CHECKLIST_CAT_NAME);
  if (state.noteChecklist && (!state.ckDraft || !state.ckDraft.length)) state.ckDraft = [{ text: '', done: false }];
  // 卡片排到"被点的那一组"下面（标题 → 标签 → 卡片）。
  // 先点分类、再填金额，输入框就该紧跟在刚点的那个分类下面；用 order 排，
  // 不搬 DOM 节点——搬的话正在聚焦的输入框会失焦，键盘闪一下，页面就抖两下。
  if (reuse) {
    if (isBill) updateBillCardTexts(shape);
    clearCardFields(shape);
  } else {
    if (kind === 'note') renderNoteCard(cat);
    else renderExpenseCard(cat, kind);
  }
  renderCardSubcats(cat);
  syncNewSubcatAction(cat);
  syncRecordDateRow();
  syncCardBookRow();
  prepareBudgetPreview(cat, kind).catch((err) => console.warn('预算预览读取失败', err));
  state.cardShape = shape;
  syncTagChips();
  /* **应用不主动滚动页面**（第 9.22 轮定稿）：自己滚一次 + iOS 为了露出输入框再滚一次
     = 用户看到"抖两下"，哪怕只点一个标签也会；"事后补一下"同样会制造第二下位移。
     所以滚动全交给 iOS，我们只负责把输入框上方压矮（见 CSS），让它的构图正好是
     「大分类标题 → 分类标签 → 输入卡」。详见 focusCardField 上面的说明。 */
  focusCardField();
  // 唯一的例外：保存按钮被键盘盖住时，键盘停稳后补一次把它露出来（见 ensureSaveButtonVisible）
}

/* 卡片第一行：字段标题 + 右边一个小字标出"这是哪一大类"（支出 / 收入 / 顺手记）。
   为什么大类要跟着卡片走：手机上键盘一弹起来，iOS 只挪可视视口、不一定真的滚动页面，
   这时候 `position: sticky` 的标题**不会吸顶**（真机上验证过，桌面上看不出来）。
   所以大类必须在"看得见的东西"上——卡片一定看得见，因为它包着正在输入的框。 */
function cardHeadRowHtml(label, kind, kindText) {
  return `<div class="card-head-row">
      <span class="field-label">${label}</span>
      <span class="cat-kind-tag ${kind}">${kindText}</span>
    </div>`;
}

// 新记录的日期：默认今天，允许在保存前改成过去日期。
function resetRecordDate() {
  state.recordDate = dayKey(Date.now());
}

function recordDateLabel(ts) {
  const key = ts || dayKey(Date.now());
  return fmtDayLabel(key);
}

function recordDateRowHtml() {
  return `<button type="button" id="record-date-open" class="record-date-row">
      <span>记录日期</span>
      <span class="record-date-value"><b id="record-date-label">${escapeHtml(recordDateLabel(state.recordDate))}</b><i>›</i></span>
    </button>`;
}

function syncRecordDateRow() {
  const label = $('#record-date-label');
  if (label) label.textContent = recordDateLabel(state.recordDate);
}

function syncEditDateRows() {
  ['edit-record-date-label', 'edit-note-date-label', 'edit-password-date-label'].forEach((id) => {
    const label = document.getElementById(id);
    if (label) label.textContent = recordDateLabel(state.editDate);
  });
}

function editedDateForSave(originalTs) {
  const base = Number(originalTs) || Date.now();
  return Core.combineDayAndTime(state.editDate || dayKey(base), base);
}

function recordDateForSave() {
  return Core.combineDayAndTime(state.recordDate || dayKey(Date.now()), Date.now());
}

// 金额框的宽度跟着内容长度走：「元」才会紧贴数字。
// （原来固定 60% 宽，打一个「0」的时候单位飘在屏幕中间）
function syncAmountWidth(el) {
  if (!el) return;
  const n = Math.max(1, String(el.value || '').length);
  el.style.width = `calc(${n}ch + 0.6em)`;
}

// 提醒时间：写进那个原生控件（它默认就在卡片上，用户想直接挑时间也行）
function setRemindValue(ts) {
  const input = $('#note-remind');
  if (input) input.value = ts ? toLocalInput(ts) : '';
  syncRemindRow();
}

// 卡片上那一行：没选时提示"点这里选时间"，选了就显示成人话
function syncRemindRow() {
  const btn = $('#remind-open');
  if (!btn) return;
  const ts = fromLocalInput($('#note-remind').value);
  btn.textContent = ts ? Core.fmtRemind(ts) : '点这里选时间';
  btn.classList.toggle('set', !!ts);
}

// <input type="datetime-local"> 要的是本地时间的 "YYYY-MM-DDTHH:mm"
function toLocalInput(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fromLocalInput(v) {
  if (!v) return 0;
  const t = new Date(v).getTime();
  return isNaN(t) ? 0 : t;
}

// 顺手记的备注：新数据存在 remark，老数据是 tags 数组
function noteRemarkText(n) {
  if (n.remark != null) return n.remark;
  return (n.tags || []).join('、');
}

function noteTitle(n) {
  const title = String(n.title || '').trim();
  if (title) return title;
  return String(n.text || '');
}

function noteBodyText(n) {
  if (!n.title) return '';
  const body = String(n.text || '');
  if (body === '清单' && Array.isArray(n.items) && n.items.length) return '';
  if (body === REMIND_CAT_NAME && n.category === REMIND_CAT_NAME) return '';
  return body;
}

// 顺手记默认选哪个分类：优先「其他」，没有就取第一个
function defaultNoteCategoryName() {
  const list = topCatsOfType('note');
  const other = list.find((c) => c.name === '其他');
  return (other || list[0] || { name: '' }).name;
}

/* —— 记账卡：金额 + 备注 ——
 * 分类 chips 去掉了：分类是刚才点标签时选的，不需要再问一遍；
 * 想换分类就点另一个标签。连分类名也不写了——上面的标签已经高亮。 */
function renderExpenseCard(cat, kind) {
  const isIncome = kind === 'income';
  /* 记账卡**没有卡片头那一行**：原来上面是「金额」+「支出/收入」两行头，
     去掉后类别标挪到金额行右侧。
     为什么值得去掉：iOS 把聚焦的输入框往屏幕上方对齐时，上面只留大约 110px。
     「大分类标题 + 两行分类标签」就要 90 多 px，再压一行卡片头就必然把标题顶出去。
     少这一行，两行标签的「支出」组也放得下（用户真机反馈的关键一条）。 */
  cardBox.innerHTML = `
    <div class="card">
      <div class="card-head-row">
        <span class="card-cat">${escapeHtml(cat.icon)} ${escapeHtml(cat.name)}</span>
        <span class="cat-kind-tag ${isIncome ? 'income' : 'expense'}">${isIncome ? '收入' : '支出'}</span>
      </div>
      <div class="subcat-block hidden" id="card-subcats">
        <div class="subcat-label">二级分类 <em>可选</em></div>
        <div class="subcat-chips" id="card-subcat-chips"></div>
      </div>
      ${recordDateRowHtml()}
      ${recordBookRowHtml()}
      <div class="amount-row">
        <span id="amount-view" class="amount-view">0</span>
        <span class="amount-unit">元</span>
      </div>
      <div id="budget-preview" class="budget-preview hidden" aria-live="polite"></div>
      <!-- 真正的值存这里；提交逻辑（submitExpenseCard）完全不用改 -->
      <input id="exp-amount" type="hidden" value="">
      <!-- 自绘数字键盘：不调系统键盘，键大、还能直接做加减（合并两笔用） -->
      <div class="keypad" id="keypad">
        <button type="button" data-k="1">1</button><button type="button" data-k="2">2</button><button type="button" data-k="3">3</button>
        <button type="button" data-k="+" class="kp-fn">+</button>
        <button type="button" data-k="4">4</button><button type="button" data-k="5">5</button><button type="button" data-k="6">6</button>
        <button type="button" data-k="-" class="kp-fn">−</button>
        <button type="button" data-k="7">7</button><button type="button" data-k="8">8</button><button type="button" data-k="9">9</button>
        <button type="button" data-k="clear" class="kp-fn">C</button>
        <button type="button" data-k=".">.</button><button type="button" data-k="0">0</button>
        <button type="button" data-k="back2" class="kp-fn">⌫</button>
        <button type="button" id="exp-done" class="kp-ok">完成</button>
      </div>
      <div class="field-label">备注</div>
      <input id="exp-remark" class="text-input" placeholder="点击记录" enterkeyhint="done">
      <button type="button" id="exp-subcat-intent" class="subcat-intent hidden" aria-pressed="false"></button>
      <button type="button" id="exp-remark-save" class="btn-primary remark-save">完成</button>
    </div>`;
  // 自绘键盘：把按键拼成一个表达式，按「完成」才算值（支持 32+18 合并两笔）
  state.amountExpr = '';
  renderAmountView();
  $('#keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !btn.dataset.k) return; // 「完成」自己单独绑了提交，别让它混进表达式
    const k = btn.dataset.k;
    if (k === 'done') { commitAmountExpr(); return; }
    if (k === 'back' || k === 'back2') { state.amountExpr = state.amountExpr.slice(0, -1); renderAmountView(); return; }
    if (k === 'clear') { state.amountExpr = ''; renderAmountView(); return; }
    // 小数点：当前这一段已经有小数点了就不再加
    if (k === '.') {
      const seg = state.amountExpr.split(/[+-]/).pop();
      if (seg.indexOf('.') >= 0) return;
    }
    // 加减号：开头不能是运算符，也不能连着两个
    if ((k === '+' || k === '-') && (!state.amountExpr || /[+-]$/.test(state.amountExpr))) return;
    state.amountExpr += k;
    renderAmountView();
  });

  // 点「备注」要调系统键盘 → 自绘键盘先收起：两层键盘叠在一起既乱、又会把金额顶出屏幕
  const remarkEl = $('#exp-remark');
  if (remarkEl) {
    const card = remarkEl.closest('.card');
    remarkEl.addEventListener('input', () => syncNewSubcatAction(cat));
    remarkEl.addEventListener('focus', () => {
      const kp = $('#keypad');
      if (kp) kp.classList.add('hidden');
      if (card) card.classList.add('remark-focus');
    });
    remarkEl.addEventListener('blur', () => {
      const kp = $('#keypad');
      if (kp) kp.classList.remove('hidden');
      if (card) card.classList.remove('remark-focus');
    });
    const remarkSave = $('#exp-remark-save');
    if (remarkSave) {
      // preventDefault 阻止输入框先 blur：否则按钮可能在 click 前先被隐藏
      remarkSave.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        commitAmountExpr();
      });
      remarkSave.addEventListener('click', () => commitAmountExpr());
    }
  }
  const subcatIntent = $('#exp-subcat-intent');
  if (subcatIntent) {
    subcatIntent.addEventListener('pointerdown', (e) => e.preventDefault());
    subcatIntent.addEventListener('click', () => {
      if (!state.newSubcatCandidate) return;
      state.useNewSubcategory = !state.useNewSubcategory;
      syncNewSubcatAction(cat);
    });
  }

  // 只做准备；聚焦由 openCard 统一做（见 focusCardField）
  const el = $('#exp-amount');
  if (el) {
    syncAmountWidth(el);
    el.addEventListener('input', () => syncAmountWidth(el));
  }
  $('#exp-done').addEventListener('click', commitAmountExpr);
}

/* —— 顺手记卡：记录框（提醒分类多一块时间选择） ——
 * 字段标题统一叫「备注」、灰字统一是「点击记录」，不按分类做差异化。 */
function renderNoteCard(cat) {
  const isRemind = cat.name === REMIND_CAT_NAME;
  const isPassword = isPasswordCategory(cat);
  cardBox.innerHTML = `
    <div class="card">
      <div class="card-head-row${isPassword ? ' password-card-head' : ''}">
        <span class="card-cat">${escapeHtml(cat.icon)} ${escapeHtml(cat.name)}</span>
        ${isPassword ? '<button type="button" id="view-passwords" class="password-book-link">全部密码 ›</button>' : ''}
      </div>
      <div class="subcat-block hidden" id="card-subcats">
        <div class="subcat-label">二级分类 <em>可选</em></div>
        <div class="subcat-chips" id="card-subcat-chips"></div>
      </div>
      ${recordDateRowHtml()}
      ${isPassword ? '' : `
      <div class="field-label">标题（可选）</div>
      <input id="note-title" class="text-input" placeholder="如：买药">`}
      ${isPassword ? `
      <div class="field-label">密码名称</div>
      <input id="password-name" class="text-input" placeholder="如：微信" autocomplete="off">
      <div class="field-label">实际密码</div>
      <div class="secret-input-row">
        <input id="password-value" class="text-input" type="password" placeholder="输入密码"
          autocapitalize="none" autocomplete="new-password" spellcheck="false">
        <button type="button" id="password-toggle" class="secret-toggle">显示</button>
      </div>
      <div class="password-security-note">仅保存在本机浏览器，未加密。</div>
      ` : state.noteChecklist ? `
      <input id="note-text" type="hidden" value="">` : `
      <div class="field-label note-content-label" id="note-text-label">内容</div>
      <input id="note-text" class="text-input" placeholder="点击记录">`}
      ${isRemind ? `
      <div class="field-label">提醒时间</div>
      <input id="note-remind" type="hidden" value="">
      <button type="button" id="remind-open" class="remind-row">点这里选时间</button>
      <div class="remind-quick" id="note-remind-quick">
        <button type="button" data-min="30">30 分钟后</button>
        <button type="button" data-min="60">1 小时后</button>
        <button type="button" data-tomorrow="9">明天 9:00</button>
        <button type="button" data-clear="1">清除</button>
      </div>` : ''}
      ${state.noteChecklist ? `<div class="ck-block">
        <div class="ck-items" id="ck-items"></div>
        <button type="button" id="ck-add" class="ck-add">＋ 加一项</button>
      </div>` : ''}
      <button type="button" id="note-save" class="btn-primary">保存</button>
    </div>`;
  if (state.noteChecklist) {
    renderCardChecklist();
    // 这里只绑一次（renderNoteCard 每次开卡片才跑）——放上面那个函数里会随每次重绘叠加
    const addBtn = $('#ck-add');
    if (addBtn) {
      addBtn.addEventListener('click', () => {
        state.ckDraft.push({ text: '', done: false });
        renderCardChecklist();
        const inputs = $('#ck-items').querySelectorAll('.ck-text');
        if (inputs[inputs.length - 1]) inputs[inputs.length - 1].focus();
      });
    }
  }

  if (isRemind) {
    $('#note-remind-quick').addEventListener('click', (e) => {
      const btn = e.target.closest('button');
      if (!btn) return;
      if (btn.dataset.clear) { setRemindValue(0); return; }
      const d = new Date();
      if (btn.dataset.min) {
        d.setTime(Date.now() + Number(btn.dataset.min) * 60000);
      } else if (btn.dataset.tomorrow) {
        d.setDate(d.getDate() + 1);
        d.setHours(Number(btn.dataset.tomorrow), 0, 0, 0);
      }
      setRemindValue(d.getTime());
    });
    // 点时间框之前先把键盘收掉：系统的时间选择器和键盘同时挤在屏幕上时很乱
    // （用 pointerdown：等 focus 完再收就晚了，选择器已经和键盘叠在一起了）
    $('#remind-open').addEventListener('click', openRemindSheet);
    syncRemindRow();
  }

  if (isPassword) {
    bindSecretToggle('#password-value', '#password-toggle');
    $('#view-passwords').addEventListener('click', () => openPasswordBook(cat.name));
  }
  $('#note-save').addEventListener('click', submitNoteCard);
}

function bindSecretToggle(inputSel, buttonSel) {
  const input = $(inputSel);
  const button = $(buttonSel);
  if (!input || !button) return;
  button.addEventListener('click', () => {
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    button.textContent = show ? '隐藏' : '显示';
    input.focus({ preventScroll: true });
  });
}

function openPasswordBook(categoryName = '') {
  const cat = passwordCategory();
  const targetCategory = categoryName || (cat ? cat.name : '');
  if (!targetCategory) {
    showToast('先到「我的」创建一个密码分类', 'warning');
    return;
  }
  closeCard();
  state.detailType = 'notes';
  state.detailTypeManual = true;
  state.detailRange = 'all';
  state.detailDay = 0;
  state.detailEndDay = 0;
  state.detailCategory = targetCategory;
  state.detailSubcategory = '';
  state.detailCategoryGroup = [];
  state.detailSearch = '';
  prefs.setValue('detail-type', 'notes');
  storeActiveDetailFilter();
  syncTypeButtons();
  switchTab('page-detail');
}

/* ---------- 6.1 保存 ---------- */
let cardSaving = false;
let doneFeedbackPromise = null;

// 完成按钮：收缩 → 画勾 → 粒子迸发。保存不等待动画，只是在关卡片前等它播完
function playDoneFeedback(btn) {
  if (!btn) return Promise.resolve();
  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  btn.classList.add('btn-done');
  const check = document.createElement('span');
  check.className = 'done-check';
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 12.5 9.5 17.5 19.5 7"/></svg>';
  btn.appendChild(check);
  if (!reduced) {
    const colors = ['var(--brand-soft)', 'var(--mint-tint)', 'var(--chart-3)'];
    for (let i = 0; i < 10; i++) {
      const p = document.createElement('i');
      p.className = 'done-particle';
      const ang = (Math.PI * 2 * i) / 10 + Math.random() * 0.3;
      const dist = 22 + Math.random() * 18;
      p.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
      p.style.setProperty('--dy', Math.sin(ang) * dist + 'px');
      p.style.background = colors[i % colors.length];
      btn.appendChild(p);
    }
  }
  doneFeedbackPromise = new Promise((resolve) => {
    setTimeout(() => {
      btn.classList.remove('btn-done');
      btn.querySelectorAll('.done-check, .done-particle').forEach((el) => el.remove());
      resolve();
    }, reduced ? 90 : 360);
  });
  return doneFeedbackPromise;
}

async function waitDoneFeedback() {
  if (!doneFeedbackPromise) return;
  await doneFeedbackPromise;
  doneFeedbackPromise = null;
}

async function submitExpenseCard() {
  if (cardSaving) return;
  const amount = parseFloat($('#exp-amount').value);
  const remark = $('#exp-remark').value.trim();
  if (isNaN(amount)) {
    showToast('金额好像不对，检查一下', 'warning');
    return;
  }
  if (amount < 0) {
    showToast('金额不能小于 0，请检查加减顺序', 'warning', { duration: 4200 });
    return;
  }
  const cat = topCatsOfType('expense').find((c) => c.name === state.selectedCat);
  const kind = cat && cat.kind === 'income' ? 'income' : 'expense';
  cardSaving = true;
  try {
    const newSubcategory = !state.selectedSubcat && state.useNewSubcategory
      ? state.newSubcatCandidate
      : '';
    playDoneFeedback($('#exp-done'));
    await saveExpenseEntry(
      amount,
      remark,
      state.selectedCat,
      kind,
      state.selectedSubcat,
      newSubcategory,
      state.cardBookId || state.currentBookId
    );
  } finally {
    cardSaving = false;
  }
}

async function submitNoteCard() {
  if (cardSaving) return;
  const cat = topCatsOfType('note').find((c) => c.name === state.selectedCat);
  if (isPasswordCategory(cat)) {
    const name = $('#password-name').value.trim();
    const password = $('#password-value').value;
    if (!name) { showToast('请输入密码名称', 'warning'); return; }
    if (!password) { showToast('请输入实际密码', 'warning'); return; }
    cardSaving = true;
    try {
      const existing = await findPasswordByName(name, state.selectedCat);
      if (existing) {
        const yes = await appConfirm({
          title: '覆盖已有密码？',
          message: `已经有「${name}」这条密码，是否用这次输入覆盖原记录？`,
          confirmText: '覆盖',
          danger: true,
        });
        if (!yes) return;
      }
      playDoneFeedback($('#note-save'));
      await savePasswordEntry(name, password, state.selectedCat, state.selectedSubcat, existing);
    } finally {
      cardSaving = false;
    }
    return;
  }
  const title = String(($('#note-title') || {}).value || '').trim();
  const textEl = $('#note-text');
  const text = textEl ? textEl.value.trim() : '';
  const remindEl = $('#note-remind');
  const remindAt = remindEl ? fromLocalInput(remindEl.value) : 0;
  const catName = state.selectedCat || '';
  const items = state.noteChecklist
    ? (state.ckDraft || []).map((it) => ({ text: String(it.text || '').trim(), done: !!it.done })).filter((it) => it.text)
    : null;
  // 「提醒」不强制写字：只选个时间也行（用户明确提的）。
  // 清单没有说明框，因此至少要有一个清单项目。
  if (state.noteChecklist && !(items && items.length)) {
    showToast('清单里先加一项再保存', 'warning');
    return;
  }
  if (!state.noteChecklist && !text && !(catName === REMIND_CAT_NAME && remindAt)) {
    showToast('写点什么，或者选个提醒时间', 'warning');
    return;
  }
  cardSaving = true;
  playDoneFeedback($('#note-save'));
  try {
    await saveNoteEntry(title, state.noteChecklist ? '清单'
      : (text || (catName === REMIND_CAT_NAME ? REMIND_CAT_NAME : '')), catName, '', remindAt, items,
    state.selectedSubcat);
  } finally {
    cardSaving = false;
  }
}

// 卡片里的输入框按回车 = 点保存（桌面上的顺手法；手机上键盘没有回车键，靠按钮）
$('#decision-card').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey) return;
  if (e.isComposing || e.keyCode === 229) return;
  const id = e.target && e.target.id;
  if (id !== 'exp-amount' && id !== 'exp-remark' && id !== 'note-title' && id !== 'note-text'
    && id !== 'password-name' && id !== 'password-value') return;
  e.preventDefault();
  if (id.indexOf('exp-') === 0 || id === 'exp-amount') submitExpenseCard();
  else submitNoteCard();
});

async function saveExpenseEntry(amount, remark, category, kind, subcategory, newSubcategory, bookId = state.currentBookId) {
  const k = kind === 'income' ? 'income' : 'expense';
  const record = {
    amount,
    remark,
    category,
    kind: k,
    date: recordDateForSave(),
    bookId: Core.normalizeBookId(bookId),
  };
  if (subcategory) record.subcategory = subcategory;
  hideInfo();
  hideUndo();
  const budgetAlertPrep = await prepareBudgetAlertsForRecord(record);
  const id = await dbAdd('records', record);
  const budgetAlert = commitBudgetAlerts(budgetAlertPrep);
  let createdSubcategory = null;
  let appliedAutoSubcategory = '';

  if (newSubcategory && !subcategory) {
    try {
      let child = subcatsOf(category, 'expense').find((c) => c.name === newSubcategory);
      if (!child) {
        const parent = topCatsOfType('expense').find((c) => c.name === category);
        const siblings = subcatsOf(category, 'expense');
        const newCat = {
          name: newSubcategory,
          icon: parent ? parent.icon : '',
          keywords: [],
          order: siblings.reduce((max, c) => Math.max(max, c.order || 0), 0) + 1,
          type: 'expense',
          kind: k,
          parent: category,
        };
        const nextId = await saveCategory(newCat);
        child = { ...newCat, id: nextId };
        createdSubcategory = child;
      }
      await dbPut('records', { ...record, id, subcategory: newSubcategory });
      appliedAutoSubcategory = newSubcategory;
    } catch (e) {
      console.error('自动子分类保存失败', e);
      if (createdSubcategory) {
        await deleteCategory(createdSubcategory.id);
        createdSubcategory = null;
        await renderCategories();
      }
      showToast('记账已保存，但子分类没建成，稍后可在「我的」添加', 'warning', { duration: 5500 });
    }
    if (createdSubcategory) await renderCategories();
  }

  const calcNote = state.amountExprNote || '';
  state.amountExprNote = '';
  const saveText = [
    calcNote,
    appliedAutoSubcategory ? `已记账 · 已添加「${appliedAutoSubcategory}」子分类`
      : (k === 'income' ? '已记收入' : '已记账'),
    budgetAlert.message,
  ].filter(Boolean).join(' · ');
  const undoRecordSave = async () => {
    await dbDelete('records', id);
    removeBudgetAlertKeys(budgetAlert.keys);
    if (createdSubcategory) await deleteCategory(createdSubcategory.id);
    await renderCategories();
    await renderDetail();
  };
  showToast(saveText, budgetAlert.message ? budgetAlert.level : 'success', {
    actionLabel: '撤销',
    action: undoRecordSave,
    duration: budgetAlert.message ? 6000 : 3000,
  });
  releaseDetailType();
  reactCompanion();
  await renderDetail();
  await waitDoneFeedback();
  closeCard(); // 回到标签列表，接着记下一笔
}

async function saveNoteEntry(title, text, category, remark, remindAt, items, subcategory) {
  const note = {
    text,
    category: category || '',
    remark: remark || '',
    date: recordDateForSave(),
  };
  if (title) note.title = title;
  if (subcategory) note.subcategory = subcategory;
  if (remindAt) note.remindAt = remindAt;
  if (items && items.length) note.items = items;
  hideInfo();
  hideUndo();
  const id = await dbAdd('notes', note);
  showUndo('已保存顺手记', async () => {
    await dbDelete('notes', id);
  });
  releaseDetailType();
  reactCompanion();
  await renderDetail();
  await waitDoneFeedback();
  closeCard();
}

function normalizedPasswordName(value) {
  return String(value || '').trim().toLocaleLowerCase();
}

async function findPasswordByName(name, category, exceptId = null) {
  const wanted = normalizedPasswordName(name);
  if (!wanted) return null;
  const rows = await dbGetAll('notes');
  return rows.find((n) => n.id !== exceptId
    && (n.category || '') === (category || '')
    && normalizedPasswordName(n.text) === wanted) || null;
}

async function savePasswordEntry(name, password, category, subcategory, existing) {
  hideInfo();
  hideUndo();
  const before = existing ? { ...existing } : null;
  const note = {
    ...(existing || {}),
    text: name,
    category: category || '',
    password,
    date: recordDateForSave(),
  };
  delete note.bookId;
  delete note.items;
  delete note.remindAt;
  delete note.remindDone;
  if (!existing && subcategory) note.subcategory = subcategory;

  let id = existing ? existing.id : null;
  if (existing) await dbPut('notes', note);
  else id = await dbAdd('notes', note);

  showUndo(existing ? '已更新密码' : '已保存密码', async () => {
    if (existing) await dbPut('notes', before);
    else await dbDelete('notes', id);
    await renderDetail();
  });
  releaseDetailType();
  reactCompanion();
  await renderDetail();
  await waitDoneFeedback();
  closeCard();
}

/* ---------- 6.2 快捷分类标签：两行（记账 / 顺手记），点一下直接记，长按可拖动排序 ---------- */
let tagDragSuppress = false; // 拖完紧接着的那次 click 要忽略，免得又存一笔

function renderTagRows() {
  // 三行：支出 / 收入 / 顺手记。原来收支挤在同一行、只靠颜色区分，
  // 那两个颜色太接近根本看不出来，现在直接分行，颜色放在每行的左侧标签上。
  const rows = [
    ['#tag-row-expense', 'expense'],
    ['#tag-row-income', 'income'],
    ['#tag-row-note', 'note'],
  ];
  rows.forEach(([sel, kind]) => {
    const box = $(sel);
    if (!box) return;
    box.innerHTML = '';
    const list = kind === 'note' ? topCatsOfType('note') : topCatsOfKind(kind);
    list.forEach((cat) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'tag-chip';
      chip.dataset.id = cat.id;
      chip.dataset.name = cat.name;
      chip.dataset.kind = kind;
      chip.innerHTML = `<span>${escapeHtml(cat.icon)}</span><span>${escapeHtml(cat.name)}</span>`;
      box.appendChild(chip);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.className = 'tag-add-chip';
    add.dataset.kind = kind;
    add.innerHTML = '<span>＋</span><span>新增分类</span>';
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      const type = kind === 'note' ? 'note' : 'expense';
      openEditCategoryModal(null, type, kind, '');
    });
    box.appendChild(add);
  });
  syncRecordGroup();
  syncTagChips();
  requestAnimationFrame(() => syncRecordCarouselLayout(false));
}

/* 高亮：只有"当前卡片选中的那个分类"是亮的。
 * 之前要判断一堆"用户手动选过没有 / 输入框里有没有内容"，因为那时有两条路；
 * 现在只有一条路，状态就一个：卡片开着没有、开的是哪个分类。 */
function syncTagChips() {
  document.querySelectorAll('.tag-row-box').forEach((box) => {
    const kind = box.dataset.kind;
    const active = state.cardKind === kind ? state.selectedCat : '';
    box.querySelectorAll('.tag-chip').forEach((chip) => {
      chip.classList.toggle('active', !!active && chip.dataset.name === active);
    });
  });
}

// 记录卡里的二级分类：只有父分类下有子分类时才出现，默认「不选」
function renderCardSubcats(cat) {
  const block = $('#card-subcats');
  const box = $('#card-subcat-chips');
  if (!block || !box) return;
  const kids = subcatsOf(cat.name, cat.type || 'expense');
  if (!kids.some((k) => k.name === state.selectedSubcat)) state.selectedSubcat = '';
  block.classList.toggle('hidden', !kids.length);
  box.innerHTML = '';
  if (!kids.length) return;
  const mk = (name, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'subcat-chip';
    b.dataset.sub = name;
    b.textContent = label;
    b.addEventListener('click', () => {
      state.selectedSubcat = name;
      syncCardSubcats();
      syncNewSubcatAction(cat);
    });
    box.appendChild(b);
  };
  mk('', '不选');
  kids.forEach((k) => mk(k.name, k.name));
  syncCardSubcats();
}

function syncCardSubcats() {
  document.querySelectorAll('#card-subcat-chips .subcat-chip').forEach((b) => {
    b.classList.toggle('active', (b.dataset.sub || '') === state.selectedSubcat);
  });
}

function syncNewSubcatAction(cat) {
  const btn = $('#exp-subcat-intent');
  if (!btn || !cat) return;
  const input = $('#exp-remark');
  const remark = input ? input.value.trim() : '';
  let next = '';
  if (!state.selectedSubcat && remark) {
    next = Core.subcategoryCandidate(remark, cat.name);
    if (next && subcatsOf(cat.name, cat.type || 'expense').some((child) => child.name === next)) {
      next = '';
    }
  }
  if (next !== state.newSubcatCandidate) state.useNewSubcategory = false;
  state.newSubcatCandidate = next || '';
  btn.classList.toggle('hidden', !next);
  btn.classList.toggle('active', !!next && state.useNewSubcategory);
  btn.setAttribute('aria-pressed', state.useNewSubcategory ? 'true' : 'false');
  btn.textContent = !next
    ? ''
    : (state.useNewSubcategory
      ? `✓ 将归入「${cat.name} · ${next}」`
      : `+ 设为子分类「${next}」`);
}

document.querySelectorAll('.tag-row-box').forEach((box) => {
  box.addEventListener('click', (e) => {
    const chip = e.target.closest('.tag-chip');
    if (!chip || tagDragSuppress || subtabSwipeSuppress) return;
    const kind = chip.dataset.kind || box.dataset.kind;
    // 再点一次已经选中的分类 = 取消（卡片上没有关闭按钮了，这样才退得出去）
    if (state.cardKind === kind && state.selectedCat === chip.dataset.name) { closeCard(); return; }
    openCard(kind, chip.dataset.name);
  });
  enableTagDrag(box, box.dataset.kind);
});

/* 长按 400ms 把标签"拎起来"拖：
 *  - 手指下面跟的是一份浮动影子（position: fixed），跟手不滞后
 *  - 原位留一个半透明的坑，其他标签用 FLIP 平滑让位
 *  - 标签是换行排列的，所以"插到哪儿"先比行再比左右，不是只比 X
 */
let tagDrag = null;

function enableTagDrag(box, kind) {
  let pressTimer = null;
  let armed = false;
  let startX = 0;
  let startY = 0;

  // 分类按钮只承担点击与长按排序；阻止手机系统的文字放大镜、复制菜单和原生拖拽
  box.addEventListener('contextmenu', (e) => e.preventDefault());
  box.addEventListener('selectstart', (e) => e.preventDefault());
  box.addEventListener('dragstart', (e) => e.preventDefault());

  box.addEventListener('pointerdown', (e) => {
    const chip = e.target.closest('.tag-chip');
    if (!chip) return;
    chip.draggable = false;
    clearTimeout(pressTimer);
    armed = true;
    startX = e.clientX;
    startY = e.clientY;
    pressTimer = setTimeout(() => liftChip(box, chip, e.clientX, e.clientY, e.pointerId), 400);
  });

  box.addEventListener('pointermove', (e) => {
    if (tagDrag && tagDrag.box === box) {
      tagDrag.pointerX = e.clientX;
      tagDrag.pointerY = e.clientY;
      return;
    }
    if (!armed) return;
    // 手指先动了 → 那是在横向滚动这一行，不是在长按
    if (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8) {
      clearTimeout(pressTimer);
      armed = false;
    }
  });

  // 拖动态下必须拦住浏览器自己的滚动；pointermove 拦不住，只有 touchmove 能拦
  box.addEventListener('touchmove', (e) => {
    if (tagDrag && tagDrag.box === box) e.preventDefault();
  }, { passive: false });

  const finish = async () => {
    clearTimeout(pressTimer);
    armed = false;
    if (tagDrag && tagDrag.box === box) await dropChip();
  };
  box.addEventListener('pointerup', finish);
  box.addEventListener('pointercancel', finish);
}

function liftChip(box, chip, x, y, pointerId) {
  // 长按计时到点时清掉浏览器可能已产生的选区，只保留应用自己的拖拽影子
  try {
    const selection = window.getSelection && window.getSelection();
    if (selection) selection.removeAllRanges();
  } catch (err) { /* 选区 API 不可用时忽略 */ }
  const r = chip.getBoundingClientRect();

  // 手指下保留当前分类的完整外观；原位只负责占位，避免视觉上出现两份分类
  const kind = box.dataset.kind || 'expense';
  const float = document.createElement('div');
  float.className = `tag-float record-box tag-float-${kind}`;
  float.style.left = `${r.left}px`;
  float.style.top = `${r.top}px`;
  float.style.width = `${r.width}px`;
  const ghost = document.createElement('span');
  ghost.className = `${chip.className} lifted`;
  ghost.innerHTML = chip.innerHTML;
  float.appendChild(ghost);
  document.body.appendChild(float);

  chip.classList.add('dragging'); // 原位只留不可见占位，保持网格槽位
  box.classList.add('drag-mode');
  if (box.setPointerCapture) {
    try { box.setPointerCapture(pointerId); } catch (err) { /* 合成事件没有真实 pointerId */ }
  }

  tagDrag = {
    box, chip, float,
    originX: x, originY: y,
    pointerX: x, pointerY: y,
    raf: null,
  };
  moveFloat(x, y);
  tagDrag.raf = requestAnimationFrame(tickDrag);

  if (typeof navigator !== 'undefined' && navigator.vibrate) {
    try { navigator.vibrate(8); } catch (err) { /* 不支持就算了 */ }
  }
}

function moveFloat(x, y) {
  const d = tagDrag;
  if (!d) return;
  d.float.style.transform = `translate(${x - d.originX}px, ${y - d.originY}px)`;
}

function tickDrag() {
  const d = tagDrag;
  if (!d) return;
  // 拖到屏幕上下边缘时让页面跟着滚，分类多、超出一屏时也能拖到位
  const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
  if (vh && typeof window.scrollBy === 'function') {
    const edge = 64;
    const step = 12;
    if (d.pointerY < edge) window.scrollBy(0, -step);
    else if (d.pointerY > vh - edge) window.scrollBy(0, step);
  }
  placeChip();
  d.raf = requestAnimationFrame(tickDrag);
}

// 按指针位置把"坑"挪到对应的槽位，其他标签用 FLIP 平滑让位
function placeChip() {
  const d = tagDrag;
  if (!d) return;
  const box = d.box;
  const kids = Array.prototype.slice.call(box.children);
  const others = kids.filter((c) => c !== d.chip);

  // 想插到第几个"别的标签"前面：先比行（Y），同一行再比左右（X）
  let insertAt = others.length;
  for (let i = 0; i < others.length; i++) {
    const r = others[i].getBoundingClientRect();
    if (d.pointerY < r.top) { insertAt = i; break; }        // 指针在这行上面 → 插它前面
    if (d.pointerY > r.bottom) continue;                     // 指针在这行下面 → 往后看
    if (d.pointerX < r.left + r.width / 2) { insertAt = i; break; } // 同一行 → 比左右
  }
  // 现在它前面已经有几个别的标签
  const chipIndex = kids.indexOf(d.chip);
  let currentAt = 0;
  for (let i = 0; i < chipIndex; i++) if (kids[i] !== d.chip) currentAt++;
  if (insertAt === currentAt) return;

  // FLIP：先记下旧位置，动完再补回来，看起来就是"滑过去"而不是"跳过去"
  const before = others.map((c) => c.getBoundingClientRect());
  box.insertBefore(d.chip, others[insertAt] || null);
  others.forEach((c, i) => {
    const now = c.getBoundingClientRect();
    const dx = before[i].left - now.left;
    const dy = before[i].top - now.top;
    if (!dx && !dy) return;
    c.style.transition = 'none';
    c.style.transform = `translate(${dx}px, ${dy}px)`;
    requestAnimationFrame(() => {
      c.style.transition = 'transform 0.16s ease';
      c.style.transform = '';
    });
  });
}

async function dropChip() {
  const d = tagDrag;
  if (!d) return;
  tagDrag = null;
  if (d.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(d.raf);
  if (d.float.remove) d.float.remove();
  d.chip.classList.remove('dragging');
  d.box.classList.remove('drag-mode');
  // 清掉 FLIP 留下的内联样式，别影响下一次
  Array.prototype.forEach.call(d.box.children, (c) => {
    c.style.transition = '';
    c.style.transform = '';
  });
  tagDragSuppress = true;
  setTimeout(() => { tagDragSuppress = false; }, 80);
  await saveTagOrder(d.box);
}

// 拖完之后把新顺序写回分类的 order，分类管理页里的顺序会跟着变
async function saveTagOrder(box) {
  const ids = Array.prototype.map.call(box.querySelectorAll('.tag-chip'), (c) => Number(c.dataset.id));
  let changed = false;
  for (let i = 0; i < ids.length; i++) {
    const cat = CATEGORIES.find((c) => c.id === ids[i]);
    if (!cat || cat.order === i + 1) continue;
    await dbPut('categories', { ...cat, order: i + 1 });
    changed = true;
  }
  if (!changed) return;
  await renderCategories(); // 里面会 loadCategories 并重画标签
}

/* ---------- 7. 撤销（3 秒内可反悔） ---------- */
// 只保留"当前这一条"可撤销的动作，新动作开始时旧的作废
let undoTimer = null;
let pendingUndo = null;

const TOAST_ICONS = {
  info: 'i',
  success: '✓',
  warning: '!',
  error: '×',
};

function showToast(text, type = 'info', {
  actionLabel = '',
  action = null,
  duration = 3000,
  hideAction = false,
} = {}) {
  const toast = $('#undo-toast');
  $('#undo-text').textContent = text;
  $('#undo-icon').textContent = TOAST_ICONS[type] || TOAST_ICONS.info;
  pendingUndo = action;
  const btn = $('#undo-btn');
  btn.textContent = actionLabel || '撤销';
  btn.classList.toggle('hidden', hideAction || !action);
  toast.className = `undo-toast toast-${TOAST_ICONS[type] ? type : 'info'}`;
  clearTimeout(undoTimer);
  undoTimer = setTimeout(hideUndo, duration);
}

function showActionToast(text, actionLabel, action, opts) {
  showToast(text, (opts && opts.type) || 'info', {
    ...(opts || {}),
    actionLabel,
    action,
  });
}

function showUndo(text, undoAction, opts) {
  showToast(text, 'success', {
    actionLabel: '撤销',
    action: undoAction,
    duration: (opts && opts.duration) || 3000,
    hideAction: !undoAction || !!(opts && opts.noUndo),
  });
}

function hideUndo() {
  clearTimeout(undoTimer);
  pendingUndo = null;
  $('#undo-toast').classList.add('hidden');
}

// 按钮只绑一次；没有待撤销动作时点了什么也不做
$('#undo-btn').addEventListener('click', async () => {
  const action = pendingUndo;
  hideUndo();
  if (!action) return;
  try {
    await action();
  } catch (e) {
    console.error('撤销失败', e);
    showToast('撤销失败，请重试', 'error', { duration: 4500 });
  }
});

let appDialogResolve = null;
let appDialogReturnFocus = null;

function finishAppDialog(result) {
  const modal = $('#app-dialog');
  if (modal) modal.classList.add('hidden');
  const resolve = appDialogResolve;
  const returnFocus = appDialogReturnFocus;
  appDialogResolve = null;
  appDialogReturnFocus = null;
  if (resolve) resolve(!!result);
  if (returnFocus && document.contains(returnFocus) && typeof returnFocus.focus === 'function') {
    returnFocus.focus({ preventScroll: true });
  }
}

function appConfirm({
  title = '请确认',
  message = '',
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
} = {}) {
  if (appDialogResolve) finishAppDialog(false);
  return new Promise((resolve) => {
    appDialogResolve = resolve;
    appDialogReturnFocus = document.activeElement;
    const modal = $('#app-dialog');
    const box = modal.querySelector('.app-dialog-box');
    const confirm = $('#app-dialog-confirm');
    $('#app-dialog-title').textContent = title;
    $('#app-dialog-message').textContent = message;
    $('#app-dialog-cancel').textContent = cancelText;
    $('#app-dialog-icon').textContent = danger ? '!' : '?';
    confirm.textContent = confirmText;
    confirm.classList.toggle('danger', !!danger);
    confirm.classList.toggle('ok', !danger);
    box.classList.toggle('danger', !!danger);
    modal.classList.remove('hidden');
    if (!isTouchDevice()) confirm.focus({ preventScroll: true });
  });
}

$('#app-dialog-cancel').addEventListener('click', () => finishAppDialog(false));
$('#app-dialog-confirm').addEventListener('click', () => finishAppDialog(true));
$('#app-dialog').addEventListener('click', (e) => {
  if (e.target === $('#app-dialog')) finishAppDialog(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && appDialogResolve) {
    e.preventDefault();
    finishAppDialog(false);
  } else if (e.key === 'Escape' && !$('#book-sheet').classList.contains('hidden')) {
    e.preventDefault();
    closeBookSheet();
  } else if (e.key === 'Escape' && !$('#book-move-modal').classList.contains('hidden')) {
    e.preventDefault();
    closeBookMoveModal();
  } else if (e.key === 'Escape' && !$('#book-modal').classList.contains('hidden')) {
    e.preventDefault();
    closeBookModal();
  } else if (e.key === 'Escape' && !$('#csv-history-sheet').classList.contains('hidden')) {
    e.preventDefault();
    closeCsvHistorySheet();
  } else if (e.key === 'Escape' && csvPickState) {
    e.preventDefault();
    closeCsvPickSheet();
  } else if (e.key === 'Escape' && csvImportState && !csvImportState.busy) {
    e.preventDefault();
    closeCsvImportModal();
  }
});

/* ---------- 8. 明细页渲染（支出 / 收入 / 顺手记 三段） ---------- */
// 每条统一包一层：kind 说明它来自哪张表，data 是原始记录。
// 注意 records / notes 两张表的 id 各自自增，一定会撞号，
// 所以定位一条记录必须用 (kind, id) 这一对，只看 id 会编辑到别的表里去。
const detailCacheByType = { expense: [], income: [], notes: [] };
const detailDataCache = { bills: [], notes: [] };

// 排序 / 筛选 / 时间范围判断都搬到了 js/core.js（纯函数、可单测），这里只做转发。
// 「某一天」是明细页自己的筛选：只比 dayKey，不用再去改 core 的 rangeWindow
function inDetailTime(ts) {
  if (state.detailRange === 'day') {
    const key = dayKey(ts);
    return key >= state.detailDay && key <= (state.detailEndDay || state.detailDay);
  }
  return inRange(ts, state.detailRange);
}

// 记录页页题只保留小可猫，不展示文字计数
function updateRecordCompanion() {
  const img = $('#companion-cat');
  if (img) img.src = state.companionMood === 'happy'
    ? './icons/xiaoke-ip-cheer.png'
    : './icons/xiaoke-ip-idle.png';
}

function reactCompanion() {
  state.companionMood = 'happy';
  const img = $('#companion-cat');
  if (img) {
    img.src = './icons/xiaoke-ip-cheer.png';
    img.classList.add('is-cheering');
  }
  clearTimeout(companionTimer);
  companionTimer = setTimeout(() => {
    state.companionMood = 'idle';
    const el = $('#companion-cat');
    if (el) {
      el.src = './icons/xiaoke-ip-idle.png';
      el.classList.remove('is-cheering');
    }
  }, 1400);
}

function ensureDetailPanes() {
  const track = $('#detail-carousel-track');
  if (!track || track.children.length === DETAIL_TYPE_ORDER.length) return;
  track.innerHTML = '';
  DETAIL_TYPE_ORDER.forEach((type) => {
    const pane = document.createElement('section');
    pane.className = 'detail-pane';
    pane.dataset.detailType = type;
    pane.innerHTML = `
      <div class="detail-list list"></div>
      <div class="detail-empty empty-state hidden">
        <div class="empty-scene">
          <div class="empty-notebook"></div>
          <img class="empty-cat" src="./icons/xiaoke-ip-write.png" alt=""
            loading="lazy" decoding="async">
        </div>
        <div class="empty-text"></div>
        <button class="empty-action go-record" type="button">去记一笔</button>
      </div>`;
    track.appendChild(pane);
  });
}

function detailPaneFor(type) {
  return document.querySelector(`.detail-pane[data-detail-type="${type}"]`);
}

const DETAIL_CAROUSEL_GAP = 12;

function setSwitchIndicator(box, indexFloat, animate) {
  const indicator = box && box.querySelector('.switch-indicator');
  const buttons = box
    ? [...box.querySelectorAll('button')].filter((button) => getComputedStyle(button).display !== 'none')
    : [];
  if (!indicator || buttons.length < 2) return;
  const index = Math.max(0, Math.min(buttons.length - 1, indexFloat));
  const leftIndex = Math.floor(index);
  const rightIndex = Math.min(buttons.length - 1, leftIndex + 1);
  const blend = index - leftIndex;
  const left = buttons[leftIndex].offsetLeft
    + (buttons[rightIndex].offsetLeft - buttons[leftIndex].offsetLeft) * blend;
  const width = buttons[leftIndex].offsetWidth
    + (buttons[rightIndex].offsetWidth - buttons[leftIndex].offsetWidth) * blend;
  indicator.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.2, 0.82, 0.2, 1), width 0.22s ease'
    : 'none';
  indicator.style.width = `${width}px`;
  indicator.style.transform = `translate3d(${left}px, 0, 0)`;
}

function detailCarouselElements() {
  const viewport = $('#detail-carousel-viewport');
  const track = $('#detail-carousel-track');
  if (!viewport || !track) return null;
  const panes = DETAIL_TYPE_ORDER.map(detailPaneFor);
  if (panes.some((el) => !el)) return null;
  return { viewport, track, panes };
}

function syncDetailCarouselLayout(animate = false) {
  const carousel = detailCarouselElements();
  if (!carousel) return;
  const idx = Math.max(0, DETAIL_TYPE_ORDER.indexOf(state.detailType));
  const width = carousel.viewport.clientWidth;
  if (!width) return;
  const step = width + DETAIL_CAROUSEL_GAP;
  carousel.track.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.2, 0.82, 0.2, 1)'
    : 'none';
  carousel.track.style.transform = `translate3d(${-idx * step}px, 0, 0)`;
  carousel.viewport.style.transition = animate ? 'height 0.18s ease' : 'none';
  carousel.viewport.style.height = `${carousel.panes[idx].getBoundingClientRect().height}px`;
  setSwitchIndicator($('#type-switch'), idx, animate);
}

function prepareDetailCarouselDrag(dx) {
  const carousel = detailCarouselElements();
  if (!carousel) return null;
  const idx = Math.max(0, DETAIL_TYPE_ORDER.indexOf(state.detailType));
  const neighborIdx = dx < 0 ? idx + 1 : idx - 1;
  const currentH = carousel.panes[idx].getBoundingClientRect().height;
  const neighborH = neighborIdx >= 0 && neighborIdx < carousel.panes.length
    ? carousel.panes[neighborIdx].getBoundingClientRect().height
    : 0;
  const step = carousel.viewport.clientWidth + DETAIL_CAROUSEL_GAP;
  carousel.track.style.transition = 'none';
  carousel.viewport.style.transition = 'height 0.1s ease';
  carousel.viewport.style.height = `${Math.max(currentH, neighborH)}px`;
  const switchBox = $('#type-switch');
  const indicator = switchBox && switchBox.querySelector('.switch-indicator');
  const buttons = switchBox ? [...switchBox.querySelectorAll('button')] : [];
  if (indicator) indicator.style.transition = 'none';
  return {
    ...carousel,
    idx,
    step,
    indicator,
    buttons: buttons.map((b) => ({ left: b.offsetLeft, width: b.offsetWidth })),
  };
}

function moveDetailCarousel(dx, dragState) {
  if (!dragState) return;
  const { idx, step, track, indicator, buttons } = dragState;
  let move = dx;
  if ((idx === 0 && dx > 0) || (idx === DETAIL_TYPE_ORDER.length - 1 && dx < 0)) {
    move = dx * 0.28;
  }
  track.style.transform = `translate3d(${-idx * step + move}px, 0, 0)`;
  if (indicator && buttons.length > 1) {
    const index = Math.max(0, Math.min(buttons.length - 1, idx - move / step));
    const lo = Math.floor(index);
    const hi = Math.min(buttons.length - 1, lo + 1);
    const blend = index - lo;
    const left = buttons[lo].left + (buttons[hi].left - buttons[lo].left) * blend;
    const width = buttons[lo].width + (buttons[hi].width - buttons[lo].width) * blend;
    indicator.style.width = `${width}px`;
    indicator.style.transform = `translate3d(${left}px, 0, 0)`;
  }
}

function detailCategoryFor(type) {
  if (state.detailCategoryGroup && state.detailCategoryGroup.length) return state.detailCategory || '其他';
  return state.detailCategory && detailCatsForType(type).some((c) => c.name === state.detailCategory)
    ? state.detailCategory
    : '';
}

function detailEntriesFor(type, bills, notes, range, category, searchText, categoryGroup = [], subcategory = '') {
  if (type === 'all') {
    const baseRaw = [
      ...bills.map((item) => ({
        kind: 'bills',
        detailType: item.kind === 'income' ? 'income' : 'expense',
        data: item,
      })),
      ...notes.map((item) => ({ kind: 'notes', detailType: 'notes', data: item })),
    ].filter((entry) => inDetailTime(entry.data.date));
    const baseSorted = baseRaw.sort((a, b) => (b.data.date || 0) - (a.data.date || 0));
    const needle = String(searchText || '').trim().toLocaleLowerCase();
    const sorted = needle
      ? baseSorted.filter((entry) => matchesDetailSearch(entry.data, entry.detailType, needle))
      : baseSorted;
    return {
      entries: sorted,
      baseCount: baseSorted.length,
      searchText: String(searchText || '').trim(),
    };
  }
  const isNote = type === 'notes';
  const kind = isNote ? 'notes' : 'bills';
  const wanted = type === 'income' ? 'income' : 'expense';
  const wantsUnassigned = subcategory === NO_SUBCATEGORY_FILTER;
  const baseRaw = (isNote ? notes : bills).filter((x) => inDetailTime(x.date)
    && (isNote || (x.kind === 'income' ? 'income' : 'expense') === wanted)
    && (categoryGroup.length
      ? categoryGroup.indexOf(x.category || '') >= 0
      : (!category || (x.category || '') === category))
    && (!subcategory
      || (wantsUnassigned
        ? !String(x.subcategory || '').trim()
        : String(x.subcategory || '').trim() === subcategory)));
  const baseSorted = sortByMode(baseRaw, 'time', isNote ? 'note' : 'expense', (x) => x.category);
  const needle = String(searchText || '').trim().toLocaleLowerCase();
  const sorted = needle
    ? baseSorted.filter((item) => matchesDetailSearch(item, type, needle))
    : baseSorted;
  return {
    entries: sorted.map((x) => ({ kind, data: x })),
    baseCount: baseSorted.length,
    searchText: String(searchText || '').trim(),
  };
}

function renderDetailPane(type, data, range, category, subcategory = '') {
  const pane = detailPaneFor(type);
  if (!pane) return;
  const box = pane.querySelector('.detail-list');
  const empty = pane.querySelector('.detail-empty');
  const isNote = type === 'notes';
  box.innerHTML = '';
  box.classList.toggle('note-category-list', isNote && !!category);

  if (!data.entries.length) {
    if (data.searchText && data.baseCount) {
      box.style.display = 'flex';
      box.appendChild(detailSearchEmpty(data.searchText));
      empty.classList.add('hidden');
      empty.style.display = 'none';
      return;
    }
    box.style.display = 'none';
    empty.classList.remove('hidden');
    empty.style.display = 'flex';
    renderDetailEmpty(empty, type, range, category, subcategory);
    return;
  }
  box.style.display = 'flex';
  empty.classList.add('hidden');
  empty.style.display = 'none';
  if (isNote) {
    const pinned = data.entries
      .filter((entry) => Number(entry.data.pinnedAt) > 0)
      .sort((a, b) => Number(b.data.pinnedAt) - Number(a.data.pinnedAt));
    const normal = data.entries.filter((entry) => !(Number(entry.data.pinnedAt) > 0));
    if (pinned.length) {
      const block = groupBlock(
        `detail|pinned|${category || 'all'}`,
        `<span class="cat-group-name">📌 置顶</span>
         <span class="cat-group-meta">${pinned.length} 条</span>`,
        pinned.map((entry) => entryRow(entry, false, '', true))
      );
      block.classList.add('pinned-group');
      box.appendChild(block);
    }
    if (category) normal.forEach((entry) => box.appendChild(entryRow(entry, true)));
    else groupBy(normal, (entry) => dayKey(entry.data.date))
      .forEach((items) => box.appendChild(dayGroupBlock(items)));
    return;
  }
  groupBy(data.entries, (e) => dayKey(e.data.date)).forEach((items) => {
    box.appendChild(dayGroupBlock(items));
  });
}

async function renderDetail() {
  const [billsAll, notesAll] = await Promise.all([
    dbGetAll('records'), dbGetAll('notes'),
  ]);
  updateBookBalances(billsAll);
  const bills = bookEntries(billsAll, state.currentBookId);
  const notes = notesAll;
  detailDataCache.bills = bills;
  detailDataCache.notes = notes;
  updateMineCounts(bills.length, notes.length);
  updateRecordCompanion(bills, notes);
  const verEl = $('#mine-version');
  if (verEl) verEl.textContent = BUILD_VERSION;

  if (!state.detailTypeManual) {
    const latestType = latestEntryType(bills, notes);
    if (latestType !== state.detailType) {
      state.detailType = latestType;
      loadStoredDetailFilter(latestType);
    }
  }
  ensureDetailPanes();
  syncDetailSearchBar(state.detailType);

  if (!(state.detailCategoryGroup && state.detailCategoryGroup.length)
      && state.detailCategory
      && !detailCatsForType(state.detailType).some((c) => c.name === state.detailCategory)) {
    state.detailCategory = '';
    state.detailSubcategory = '';
    state.detailCategoryGroup = [];
    state.detailSearch = '';
    storeActiveDetailFilter();
  }

  const searching = !!String(state.detailSearch || '').trim();
  if (searching && !state.searchMode) {
    state.searchType = 'all';
    state.searchRange = 'all';
    state.searchDay = 0;
    state.searchEndDay = 0;
    state.searchCategory = '';
  }
  state.searchMode = searching;
  syncTypeButtons();
  syncDetailFilterLabel();
  syncFilterSheet();
  $('#page-detail').classList.toggle('global-searching', searching);
  $('#detail-global-results').classList.toggle('hidden', !searching);
  if (searching) renderGlobalSearchResults(state.detailSearch);
  else renderAllDetailPanes();
}

function renderAllDetailPanes({ sync = true } = {}) {
  const { bills, notes } = detailDataCache;
  const range = state.detailRange;
  DETAIL_TYPE_ORDER.forEach((type) => {
    const category = detailCategoryFor(type);
    const categoryGroup = type === state.detailType ? (state.detailCategoryGroup || []) : [];
    const subcategory = type === state.detailType ? (state.detailSubcategory || '') : '';
    const data = detailEntriesFor(type, bills, notes, range, category, '', categoryGroup, subcategory);
    detailCacheByType[type] = data.entries;
    renderDetailPane(type, data, range, category, subcategory);
  });

  const activeEntries = detailCacheByType[state.detailType] || [];
  const pageIp = $('#detail-page-ip');
  if (pageIp) pageIp.classList.toggle('hidden', !activeEntries.length);
  syncDetailFilterLabel();
  syncFilterSheet();
  if (sync) syncDetailCarouselLayout(false);
}

function renderGlobalSearchResults(query) {
  const needle = String(query || '').trim().toLocaleLowerCase();
  const { bills, notes } = detailDataCache;
  const matching = [
    ...bills.map((item) => ({
      kind: 'bills',
      detailType: item.kind === 'income' ? 'income' : 'expense',
      data: item,
    })),
    ...notes.map((item) => ({ kind: 'notes', detailType: 'notes', data: item })),
  ].filter((entry) => matchesDetailSearch(entry.data, entry.detailType, needle));
  const timeFiltered = matching.filter((entry) => inSearchTime(entry.data.date));
  const counts = {
    all: timeFiltered.length,
    expense: timeFiltered.filter((entry) => entry.detailType === 'expense').length,
    income: timeFiltered.filter((entry) => entry.detailType === 'income').length,
    notes: timeFiltered.filter((entry) => entry.detailType === 'notes').length,
  };
  syncSearchTypeCounts(counts);
  syncSearchTypeIndicator(false);
  const entries = timeFiltered
    .filter((entry) => state.searchType === 'all' || entry.detailType === state.searchType)
    .filter((entry) => {
      if (!state.searchCategory || state.searchType === 'all') return true;
      return (entry.data.category || '') === state.searchCategory;
    })
    .sort((a, b) => (b.data.date || 0) - (a.data.date || 0));

  const list = $('#detail-global-list');
  list.innerHTML = '';
  $('#detail-page-ip').classList.toggle('hidden', !entries.length);
  if (!entries.length) {
    list.appendChild(detailSearchEmpty(query));
    return;
  }
  groupBy(entries, (entry) => dayKey(entry.data.date)).forEach((items) => {
    list.appendChild(globalDayGroupBlock(items));
  });
}

function inSearchTime(ts) {
  if (state.searchRange === 'day') {
    const value = dayKey(ts);
    return value >= state.searchDay && value <= (state.searchEndDay || state.searchDay);
  }
  return inRange(ts, state.searchRange);
}

function syncSearchTypeCounts(counts) {
  const labels = { all: '全部', expense: '支出', income: '收入', notes: '顺手记' };
  document.querySelectorAll('#type-switch .type-btn').forEach((button) => {
    const type = button.dataset.type;
    button.textContent = state.searchMode ? `${labels[type]} ${counts[type] || 0}` : labels[type];
  });
}

function globalDayGroupBlock(entries) {
  const expenseCount = entries.filter((e) => e.detailType === 'expense').length;
  const incomeCount = entries.filter((e) => e.detailType === 'income').length;
  const noteCount = entries.filter((e) => e.detailType === 'notes').length;
  const pieces = [];
  if (expenseCount) pieces.push(`${expenseCount} 笔支出`);
  if (incomeCount) pieces.push(`${incomeCount} 笔收入`);
  if (noteCount) pieces.push(`${noteCount} 条顺手记`);
  return groupBlock(
    `detail|search|${dayKey(entries[0].data.date)}`,
    `<span class="cat-group-name">${escapeHtml(fmtDayLabel(entries[0].data.date))}</span>
     <span class="cat-group-meta">${pieces.join(' · ')}</span>`,
    entries.map((e) => entryRow(e, false, e.detailType))
  );
}

function matchesDetailSearch(item, type, needle) {
  if (!needle) return true;
  let parts;
  if (type === 'notes') {
    parts = isPasswordCategory(item.category)
      ? [item.text]
      : [
        item.title,
        item.text,
        item.remark,
        item.subcategory,
        ...(Array.isArray(item.items) ? item.items.map((row) => row.text) : []),
      ];
  } else {
    const amount = fmtAmount(item.amount);
    parts = [
      item.category,
      item.subcategory,
      item.remark,
      amount,
      String(item.amount),
      `-${amount}`,
      `-¥${amount}`,
      `+¥${amount}`,
    ];
  }
  return parts.join('\n').toLocaleLowerCase().includes(needle);
}

function syncDetailSearchBar(type) {
  const shell = $('#detail-search-shell');
  const bar = $('#detail-search-bar');
  const input = $('#detail-search-input');
  const clear = $('#detail-search-clear');
  const page = $('#page-detail');
  if (!shell || !bar || !input || !clear) return;
  shell.classList.remove('hidden');
  if (page) page.classList.add('detail-search-visible');
  input.placeholder = `搜索「${currentBook().name}」的明细`;
  input.value = state.detailSearch || '';
  clear.classList.toggle('hidden', !state.detailSearch);
}

function detailSearchEmpty(query) {
  const el = document.createElement('div');
  el.className = 'detail-search-empty';
  el.innerHTML = `没有找到与「<b>${escapeHtml(query)}</b>」匹配的记录。`;
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.dataset.clearDetailSearch = '1';
  clear.textContent = '清除搜索';
  el.appendChild(document.createElement('br'));
  el.appendChild(clear);
  return el;
}

// 一条条目 -> 一行 DOM
function entryRow(entry, hideCatName, detailType = entry.detailType || '', fullTime = false) {
  const row = entry.kind === 'bills'
    ? billRow(entry.data, hideCatName)
    : noteRow(entry.data, hideCatName, fullTime);
  if (detailType) row.dataset.detailType = detailType;
  return row;
}

// 空列表提示语：分清楚是"筛出来是空的"还是"本来就没有"
/* 空列表时该显示什么。
 * 不只是"没有数据"，还要说清楚**这里是什么**、**我该干嘛**。 */
function renderDetailEmpty(empty, type, range, category, subcategory = '') {
  const scope = range === 'all' ? '' : '这个范围里';
  const usesBook = type === 'expense' || type === 'income';
  const bookName = usesBook ? `「${currentBook().name}」` : '';
  let text = '';
  let action = '去记一笔';

  if (category) {
    const categoryLabel = subcategory
      ? `${category} · ${subcategory === NO_SUBCATEGORY_FILTER ? '未选子分类' : subcategory}`
      : category;
    text = `${bookName}${scope ? '这个范围里' : ''}没有「${categoryLabel}」的记录。\n\n点上方「筛选」可以换分类，或者看全部分类。`;
  } else if (type === 'all') {
    text = scope
      ? '这个范围里还没有任何记录'
      : '还没有任何明细。\n\n回「记录」页，记一笔支出、收入或顺手记后，这里会按日期汇总展示。';
  } else if (type === 'income') {
    text = scope
      ? `${bookName}这个范围里还没有收入`
      : `${bookName}还没有收入。\n\n回「记录」页，点下面那一行收入分类（工资 / 红包 / 其他收入）就能记。`;
  } else if (type === 'expense') {
    text = scope
      ? `${bookName}这个范围里还没有支出`
      : `${bookName}还没有支出。\n\n回「记录」页，点一下支出分类（餐饮 / 交通 …），填个金额就行。`;
  } else {
    text = scope
      ? '这个范围里还没有顺手记'
      : '还没有顺手记。\n\n顺手记是没有金额的那些：待办、密码、备忘。点一下对应的分类记一句就行。';
  }

  const cat = empty.querySelector('.empty-cat');
  if (cat) cat.src = type === 'expense'
    ? './icons/xiaoke-ip-write.png'
    : './icons/xiaoke-ip-think.png';
  empty.querySelector('.empty-text').textContent = text;
  empty.querySelector('.empty-action').textContent = action;
}

// groupBy / dayKey / fmtDayLabel 也都在 js/core.js

// 账目里存的是分类名，而记账 / 顺手记可能有同名分类（比如都有「其他」），
// 所以优先按记账分类找图标；实在找不到就按原名显示，不能显示成「待分类」误导人
function expenseCatOf(name, type = 'expense') {
  return topCatsOfType(type).find((c) => c.name === name)
    || CATEGORIES.find((c) => c.name === name && (c.type || 'expense') === type)
    || { name: name || '未分类', icon: '📦' };
}

// 一条记账（hideCatName = 在"按分类"的分组里，标题就不重复写分类名）
function billRow(r, hideCatName) {
  const cat = expenseCatOf(r.category);
  const isIncome = r.kind === 'income';
  const item = document.createElement('div');
  item.className = 'list-item' + (isIncome ? ' income' : '');
  item.dataset.id = r.id;
  item.dataset.kind = 'bills';
  /* 行结构（和主流记账 App 一致）：
       第一行：分类名（主信息）              金额
       第二行：备注 · 时间（次要信息，小一号灰字）
     按天分组时**不再重复写日期**（分组标题已经写了"今天/昨天"），只留具体时间。
     编辑按钮去掉：点整行就是编辑（用户的习惯，也是主流做法）；删除留一个图标。*/
  const sub = [r.remark ? escapeHtml(r.remark) : '', hideCatName ? fmtTime(r.date) : hhmm(r.date)]
    .filter(Boolean).join(' · ');
  item.innerHTML = `
    <div class="item-icon">${escapeHtml(cat.icon)}</div>
    <div class="item-main">
      <div class="item-title">${escapeHtml(cat.name)}${r.subcategory ? ` · ${escapeHtml(r.subcategory)}` : ''}</div>
      <div class="item-sub">${sub}</div>
    </div>
    <div class="item-amount${isIncome ? ' income' : ''}">${fmtAmount(r.amount)}</div>
    <div class="item-actions bill-delete-actions">
      ${iconBtn('danger del-rec', '删除', SVG_TRASH, r.id)}
    </div>`;
  return item;
}

// 折叠记忆：存 localStorage，刷新和切 Tab 之后还保持；「我的」页可以一键全展开
const collapsedGroups = new Set(prefs.getCollapsed('detail'));

function toggleGroupCollapsed(key) {
  if (collapsedGroups.has(key)) collapsedGroups.delete(key);
  else collapsedGroups.add(key);
  prefs.setCollapsed('detail', Array.from(collapsedGroups));
  return collapsedGroups.has(key);
}

function expandAllGroups() {
  collapsedGroups.clear();
  prefs.clearCollapsed('detail');
  renderDetail();
}

// 分组的统一外壳：可折叠、吸顶的标题 + 包框
function groupBlock(key, headHtml, rows) {
  const wrap = document.createElement('div');
  wrap.className = 'cat-group-block' + (collapsedGroups.has(key) ? ' collapsed' : '');
  wrap.dataset.groupKey = key;
  wrap.innerHTML = `
    <div class="cat-group-head">
      <span class="cat-group-caret">${SVG_CARET}</span>
      ${headHtml}
    </div>
    <div class="group-list"></div>`;
  const listBox = wrap.querySelector('.group-list');
  rows.forEach((el) => listBox.appendChild(el));
  return wrap;
}

// 分组标题里的当日/当类汇总
function billsMetaOf(entries) {
  const bills = entries.filter((e) => e.kind === 'bills');
  const total = bills.reduce((s, e) => s + (Number(e.data.amount) || 0), 0);
  return `${bills.length} 笔 · ¥${fmtAmount(total)}`;
}

// 一组（同一天）：日期 + 当日汇总；记账和顺手记混在一起
function dayGroupBlock(entries) {
  const entryTypes = new Set(entries.map((e) => (
    e.detailType || (e.kind === 'notes' ? 'notes' : (e.data.kind === 'income' ? 'income' : 'expense'))
  )));
  if (entryTypes.size > 1) {
    const expenseCount = entries.filter((e) => e.detailType === 'expense'
      || (e.kind === 'bills' && e.data.kind !== 'income')).length;
    const incomeCount = entries.filter((e) => e.detailType === 'income'
      || (e.kind === 'bills' && e.data.kind === 'income')).length;
    const noteCount = entries.filter((e) => e.kind === 'notes').length;
    const pieces = [];
    if (expenseCount) pieces.push(`${expenseCount} 笔支出`);
    if (incomeCount) pieces.push(`${incomeCount} 笔收入`);
    if (noteCount) pieces.push(`${noteCount} 条顺手记`);
    return groupBlock(
      `detail|all|time|${dayKey(entries[0].data.date)}`,
      `<span class="cat-group-name">${escapeHtml(fmtDayLabel(entries[0].data.date))}</span>
       <span class="cat-group-meta">${pieces.join(' · ')}</span>`,
      entries.map((e) => entryRow(e, false, e.detailType || ''))
    );
  }
  const bills = entries.filter((e) => e.kind === 'bills');
  const notes = entries.filter((e) => e.kind === 'notes');
  const pieces = [];
  if (bills.length) pieces.push(billsMetaOf(entries));
  if (notes.length) pieces.push(`${notes.length} 条`);

  return groupBlock(
    `detail|time|${dayKey(entries[0].data.date)}`,
    `<span class="cat-group-name">${escapeHtml(fmtDayLabel(entries[0].data.date))}</span>
     <span class="cat-group-meta">${pieces.join(' · ')}</span>`,
    entries.map((e) => entryRow(e, false, e.detailType || ''))
  );
}

/* ---------- 记账条目编辑（改金额 / 分类 / 备注） ---------- */
/* 明细列表只绑这一次：点行本身或点「编辑」都是编辑，点「删除」是删除。
   记账 / 顺手记两张表的 id 会撞号，所以按 (kind, id) 找。 */
$('#page-detail').addEventListener('click', async (e) => {
  if (rowSwipeSuppress) return;
  const row = e.target.closest('.list-item');
  if (!row) return;
  const entry = findEntry(row);
  if (!entry) return;

  if (e.target.closest('select')) return; // 点下拉本身别弹编辑

  if (entry.kind === 'bills') {
    if (e.target.closest('.del-rec')) { await deleteRecord(entry.data); return; }
    openEditRecordModal(entry.data);
    return;
  }
  if (isPasswordCategory(entry.data.category)) {
    if (e.target.closest('.del-note')) { await deleteNote(entry.data); return; }
    const reveal = e.target.closest('.pw-reveal');
    if (reveal) {
      const value = row.querySelector('.password-value');
      const show = reveal.getAttribute('aria-pressed') !== 'true';
      if (value) value.textContent = show ? entry.data.password : '••••••••';
      reveal.innerHTML = show ? SVG_EYE_OFF : SVG_EYE;
      reveal.setAttribute('aria-pressed', String(show));
      reveal.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
      reveal.title = show ? '隐藏密码' : '显示密码';
      return;
    }
    const copy = e.target.closest('.pw-copy');
    if (copy) {
      if (await copyPasswordValue(entry.data.password || '')) flashCopied(copy);
      return;
    }
    openEditPasswordModal(entry.data);
    return;
  }
  if (e.target.closest('.del-note')) { await deleteNote(entry.data); return; }
  if (e.target.closest('[data-inline-note-item]')) return;
  if (e.target.closest('.pin-note')) {
    await toggleNotePinned(entry.data);
    return;
  }
  const quickCopy = e.target.closest('.note-body-copy');
  if (quickCopy) {
    const value = Core.noteBodyCopyText(entry.data);
    if (await copyTextValue(value, '正文已复制')) flashCopied(quickCopy);
    return;
  }
  if (e.target.closest('.note-inline-edit')) {
    openEditNoteModal(entry.data);
    return;
  }
  const copy = e.target.closest('.note-copy');
  if (copy) {
    const value = Core.noteCopyText(entry.data);
    if (!value) {
      showToast('这条记录没有可复制的内容', 'info');
      return;
    }
    if (await copyTextValue(value, '内容已复制')) flashInlineCopy(copy);
    return;
  }
  if (e.target.closest('.note-inline-panel')) return;
  toggleExpandedNoteRow(entry.data.id, row);
});

function toggleExpandedNoteRow(id, sourceRow) {
  const next = Number(state.expandedNoteId) === Number(id) ? null : Number(id);
  state.expandedNoteId = next;
  const scope = sourceRow?.closest('.detail-global-list, .detail-pane') || document;
  scope.querySelectorAll('.note-entry.expanded').forEach((row) => {
    if (row.dataset.id !== String(next)) row.classList.remove('expanded');
  });
  if (!next) return;
  const row = scope.querySelector(`.note-entry[data-id="${next}"]`);
  if (!row) return;
  row.classList.add('expanded');
  requestAnimationFrame(() => {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > window.innerHeight - 90) {
      row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  });
}

$('#page-detail').addEventListener('change', async (e) => {
  const box = e.target.closest('[data-inline-note-item]');
  if (!box) return;
  const row = box.closest('.note-entry');
  const entry = row && findEntry(row);
  if (!entry || !Array.isArray(entry.data.items)) return;
  const index = Number(box.dataset.inlineNoteItem);
  const old = entry.data;
  const next = {
    ...old,
    items: old.items.map((it, i) => (i === index ? { ...it, done: box.checked } : { ...it })),
  };
  hideUndo();
  await dbPut('notes', next);
  await renderDetail();
  showUndo('清单已更新', async () => {
    await dbPut('notes', old);
    await renderDetail();
  });
});

// 从一行 DOM 反查它在缓存里的条目（必须 kind + id 一起比）
function findEntry(row) {
  const id = Number(row.dataset.id);
  const kind = row.dataset.kind;
  const type = row.dataset.detailType
    || row.closest('.detail-pane')?.dataset.detailType
    || state.detailType;
  const cached = (detailCacheByType[type] || [])
    .find((x) => x.kind === kind && Number(x.data.id) === id);
  if (cached) return cached;
  const source = kind === 'notes' ? detailDataCache.notes : detailDataCache.bills;
  return source.find((item) => Number(item.id) === id)
    ? { kind, detailType: type, data: source.find((item) => Number(item.id) === id) }
    : null;
}

// 删除一条记账（ask=false 用于左滑删除，靠撤销兜底）
async function deleteRecord(record, ask = true) {
  if (ask) {
    const yes = await appConfirm({
      title: '删除这条记账？',
      message: `${record.remark || '（无备注）'}\n¥${fmtAmount(record.amount)}\n\n删除后 3 秒内可以撤销。`,
      confirmText: '删除',
      danger: true,
    });
    if (!yes) return;
  }
  // 以数据库里的当前内容为准，别拿列表缓存（缓存可能是旧的，撤销会还原成旧版本）
  const fresh = (await dbGetAll('records')).find((r) => r.id === record.id) || record;
  hideUndo();
  await dbDelete('records', fresh.id);
  await renderDetail();
  showUndo('已删除记账', async () => {
    await dbAdd('records', { ...fresh }); // 连 id 一起还原
    await renderDetail();
  });
}

function openEditRecordModal(record) {
  state.editingRecordId = record.id;
  state.editingStore = 'records';
  state.editingBookId = Core.recordBookId(record);
  state.editingRecordKind = record.kind === 'income' ? 'income' : 'expense';
  state.editingRecordCategory = record.category || '';
  state.editingRecordSubcat = record.subcategory || '';
  state.editDate = dayKey(record.date || Date.now());
  syncEditDateRows();

  $('#record-modal .modal-title').textContent = '编辑记账';
  $('#edit-cat-label').textContent = state.editingRecordKind === 'income' ? '收入分类' : '支出分类';
  $('#edit-amount').value = record.amount;
  syncAmountWidth($('#edit-amount'));
  $('#edit-remark').value = record.remark || '';
  renderEditCats();
  syncEditBookRows();

  $('#record-modal').classList.remove('hidden');
  focusIfDesktop($('#edit-amount'));
}

// 编辑弹窗只展示原记录所属的收支分类，不能在支出记录里混入收入分类。
function renderEditCats() {
  const box = $('#edit-cats');
  box.innerHTML = '';
  const kind = state.editingRecordKind === 'income' ? 'income' : 'expense';
  const list = topCatsOfKind(kind).map((c) => ({ name: c.name, icon: c.icon, kind }));

  list.forEach((c) => {
    const chip = document.createElement('button');
    chip.className = 'cat-chip' + (c.name === state.editingRecordCategory ? ' active' : '')
      + (c.kind === 'income' ? ' income' : '');
    chip.textContent = `${c.icon} ${c.name}`;
    chip.addEventListener('click', () => {
      state.editingRecordCategory = c.name;
      if (!subcatsOf(c.name, 'expense').some((k) => k.name === state.editingRecordSubcat)) {
        state.editingRecordSubcat = '';
      }
      renderEditCats();
    });
    box.appendChild(chip);
  });
  renderEditSubcats();
}

// 编辑记账时的二级分类 chips：只有父分类下有子分类才出现
function renderEditSubcats() {
  const label = $('#edit-subcat-label');
  const box = $('#edit-subcats');
  const parent = state.editingRecordCategory;
  const kids = parent ? subcatsOf(parent, 'expense') : [];
  if (!kids.some((k) => k.name === state.editingRecordSubcat)) state.editingRecordSubcat = '';
  label.classList.toggle('hidden', !kids.length);
  box.classList.toggle('hidden', !kids.length);
  box.innerHTML = '';
  if (!kids.length) return;
  const mk = (name, text) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cat-chip' + ((state.editingRecordSubcat || '') === name ? ' active' : '');
    b.textContent = text;
    b.addEventListener('click', () => {
      state.editingRecordSubcat = name;
      renderEditSubcats();
    });
    box.appendChild(b);
  };
  mk('', '不选');
  kids.forEach((k) => mk(k.name, k.name));
}

function closeRecordModal() {
  $('#record-modal').classList.add('hidden');
  state.editingRecordId = null;
  state.editingRecordCategory = null;
  state.editingRecordKind = 'expense';
  state.editingRecordSubcat = '';
  state.editingStore = null;
  state.editingBookId = state.currentBookId;
}

async function handleSaveRecord() {
  const id = state.editingRecordId;
  const store = state.editingStore || 'records';
  const category = state.editingRecordCategory;
  const amount = parseFloat($('#edit-amount').value);
  const remark = $('#edit-remark').value.trim();

  if (isNaN(amount)) { showToast('金额好像不对，检查一下', 'warning'); return; }
  if (amount < 0) { showToast('金额不能小于 0，请检查加减顺序', 'warning', { duration: 4200 }); return; }
  if (!category) { showToast('选一个分类吧', 'warning'); return; }

  const old = (await dbGetAll(store)).find((r) => r.id === id);
  if (!old) { closeRecordModal(); return; }

  // 编辑弹窗按原记录类型只展示对应分类，保存时也保持原收支类型。
  const kind = state.editingRecordKind === 'income' ? 'income' : 'expense';
  const catOf = topCatsOfKind(kind).find((c) => c.name === category);
  if (!catOf) {
    showToast(`请选择${kind === 'income' ? '收入' : '支出'}分类`, 'warning');
    return;
  }

  const nextRecord = {
    ...old,
    amount,
    remark,
    category,
    kind,
    subcategory: state.editingRecordSubcat || '',
    date: editedDateForSave(old.date),
    bookId: Core.normalizeBookId(state.editingBookId || Core.recordBookId(old)),
  };
  const budgetAlertPrep = await prepareBudgetAlertsForRecord(nextRecord, old.id);
  hideUndo();
  let learned = null;
  await dbPut('records', nextRecord);
  const budgetAlert = commitBudgetAlerts(budgetAlertPrep);
  if (category !== old.category) {
    learned = await learnCategoryKeyword(remark, category, (matchCategory(remark, 'expense') || {}).name);
  }
  const undoAction = async () => {
    await dbPut('records', old);
    await unlearnKeyword(learned);
  };

  closeRecordModal();
  await renderDetail();
  const saveText = budgetAlert.message ? `已修改 · ${budgetAlert.message}` : '已修改';
  showToast(saveText, budgetAlert.message ? budgetAlert.level : 'success', {
    actionLabel: '撤销',
    action: async () => {
      removeBudgetAlertKeys(budgetAlert.keys);
      await undoAction();
      await renderDetail();
    },
    duration: budgetAlert.message ? 6000 : 3000,
  });
}

function inlineChecklistHtml(items) {
  const list = (items || []).filter((it) => String(it.text || '').trim());
  const done = list.filter((it) => it.done).length;
  const total = list.length;
  const ratio = total ? done / total : 0;
  const circumference = 2 * Math.PI * 15;
  return `<div class="note-inline-checklist">
    <div class="ck-progress-head note-inline-ck-head" style="--ck-p:${ratio}">
      <div class="ck-ring">
        <svg viewBox="0 0 36 36" aria-hidden="true">
          <circle class="ck-ring-bg" cx="18" cy="18" r="15"></circle>
          <circle class="ck-ring-fill" cx="18" cy="18" r="15"
            stroke-dasharray="${circumference}" stroke-dashoffset="${circumference * (1 - ratio)}"></circle>
        </svg>
        <b class="ck-ring-num">${done}/${total}</b>
      </div>
      <div class="ck-progress-copy">
        <div class="ck-progress-title">清单进度</div>
        <div class="ck-progress-sub">${done === total ? '全部完成' : `还差 ${total - done} 项`}</div>
      </div>
    </div>
    <div class="note-inline-checks">
      ${items.map((it, i) => `<label class="note-inline-check-row${it.done ? ' done' : ''}">
        <input type="checkbox" data-inline-note-item="${i}"${it.done ? ' checked' : ''}>
        <span>${escapeHtml(it.text)}</span>
      </label>`).join('')}
    </div>
  </div>`;
}

function noteInlineActionsHtml(isChecklist) {
  const copyLabel = isChecklist ? '复制完整清单' : '复制完整内容';
  return `<div class="note-inline-actions">
    <button type="button" class="note-inline-action note-copy" aria-label="${copyLabel}">
      <span class="note-inline-action-icon">${SVG_COPY}</span>
      <span class="note-inline-action-label">${copyLabel}</span>
    </button>
    <button type="button" class="note-inline-action note-inline-edit">
      <span class="note-inline-action-icon">${SVG_EDIT}</span>
      <span>编辑</span>
    </button>
  </div>`;
}

// 一条顺手记（hideCatName = 当前是只看分类，列表里不再重复分类名）
function noteRow(n, hideCatName, fullTime = false) {
  if (isPasswordCategory(n.category)) return passwordRow(n, fullTime);
  const cat = topCatsOfType('note').find((c) => c.name === n.category) || null;
  const due = n.remindAt && !n.remindDone && n.remindAt <= Date.now();
  const remindHtml = n.remindAt
    ? `<span class="remind-tag${due ? ' overdue' : ''}">🔔 ${escapeHtml(Core.fmtRemind(n.remindAt))}</span> · `
    : '';
  const catLabel = cat ? cat.name + (n.subcategory ? ` · ${n.subcategory}` : '') : '';
  const title = noteTitle(n) || (Array.isArray(n.items) && n.items.length ? '清单' : '');
  const noteBody = noteBodyText(n);
  const isChecklist = Array.isArray(n.items) && n.items.length > 0;
  const doneCount = isChecklist ? n.items.filter((it) => it.done).length : 0;
  const checklistMeta = isChecklist ? `完成 ${doneCount}/${n.items.length}` : '';
  const sub = [hideCatName ? '' : catLabel, checklistMeta, noteRemarkText(n),
    hideCatName || fullTime ? fmtTime(n.date) : hhmm(n.date)].filter(Boolean).join(' · ');
  const quickCopyValue = Core.noteBodyCopyText(n);
  const pinned = Number(n.pinnedAt) > 0;
  const expanded = Number(state.expandedNoteId) === Number(n.id);
  const item = document.createElement('div');
  item.className = 'list-item note-entry'
    + (noteBody ? ' has-note-body' : '')
    + (expanded ? ' expanded' : '');
  item.dataset.id = n.id;
  item.dataset.kind = 'notes';
  item.innerHTML = `
    <div class="item-icon">${escapeHtml(cat ? cat.icon : '📝')}</div>
    <div class="item-main">
      <div class="note-row-head">
        <div class="item-title note-entry-title">${escapeHtml(title)}</div>
      </div>
      ${noteBody ? `<div class="note-entry-body">${escapeHtml(noteBody)}</div>` : ''}
      <div class="note-meta-line">
        <div class="item-sub note-entry-sub">${remindHtml}${escapeHtml(sub)}</div>
        <div class="note-actions">
          ${quickCopyValue ? iconBtn('note-body-copy', '复制正文', SVG_COPY, n.id) : ''}
          ${iconBtn('pin-note' + (pinned ? ' active' : ''), pinned ? '取消置顶' : '置顶', SVG_PIN, n.id)}
          ${iconBtn('danger del-note', '删除', SVG_TRASH, n.id)}
        </div>
      </div>
      <div class="note-inline-panel">
        ${isChecklist ? inlineChecklistHtml(n.items) : ''}
        ${noteInlineActionsHtml(isChecklist)}
      </div>
    </div>`;
  return item;
}

function passwordRow(n, fullTime = false) {
  const item = document.createElement('div');
  item.className = 'list-item password-row';
  item.dataset.id = n.id;
  item.dataset.kind = 'notes';
  const hasPassword = typeof n.password === 'string' && n.password.length > 0;
  const pinned = Number(n.pinnedAt) > 0;
  item.innerHTML = `
    <div class="item-icon">🔑</div>
    <div class="item-main">
      <div class="note-row-head">
        <div class="item-title">${escapeHtml(n.text || '未命名密码')}</div>
      </div>
      <div class="note-meta-line password-line">
        ${fullTime ? `<span class="password-pinned-time">${escapeHtml(fmtTime(n.date))}</span>` : ''}
        <span class="password-value">${hasPassword ? '••••••••' : '点一下补录实际密码'}</span>
        <div class="note-actions password-actions">
          ${hasPassword ? `<button type="button" class="password-icon-btn pw-reveal"
            aria-label="显示密码" aria-pressed="false" title="显示密码">${SVG_EYE}</button>
          <button type="button" class="password-icon-btn pw-copy"
            aria-label="复制密码" title="复制密码">${SVG_COPY}</button>` : ''}
          ${iconBtn('pin-note' + (pinned ? ' active' : ''), pinned ? '取消置顶' : '置顶', SVG_PIN, n.id)}
          ${iconBtn('danger del-note password-delete', '删除', SVG_TRASH, n.id)}
        </div>
      </div>
    </div>`;
  return item;
}

async function copyTextValue(value, successMessage = '已复制') {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const input = document.createElement('textarea');
      input.value = value;
      input.style.position = 'fixed';
      input.style.opacity = '0';
      document.body.appendChild(input);
      input.select();
      document.execCommand('copy');
      input.remove();
    }
    showUndo(successMessage, null, { noUndo: true });
    return true;
  } catch (e) {
    showToast('复制失败，请长按内容手动复制', 'error', { duration: 4500 });
    return false;
  }
}

async function copyPasswordValue(value) {
  return copyTextValue(value, '密码已复制');
}

function flashCopied(button) {
  if (!button) return;
  clearTimeout(button._copiedTimer);
  const label = button.dataset.copyLabel
    || button.getAttribute('aria-label')
    || '复制';
  button.dataset.copyLabel = label;
  button.classList.add('copied');
  button.innerHTML = SVG_CHECK;
  button.setAttribute('aria-label', '已复制');
  button.title = '已复制';
  button._copiedTimer = setTimeout(() => {
    button.classList.remove('copied');
    button.innerHTML = SVG_COPY;
    button.setAttribute('aria-label', label);
    button.title = label;
  }, 1100);
}

function flashInlineCopy(button) {
  if (!button) return;
  clearTimeout(button._copiedTimer);
  const icon = button.querySelector('.note-inline-action-icon');
  const label = button.querySelector('.note-inline-action-label');
  if (!icon || !label) return;
  if (!button.dataset.copyLabel) button.dataset.copyLabel = label.textContent;
  button.classList.add('copied');
  icon.innerHTML = SVG_CHECK;
  label.textContent = '已复制';
  button.setAttribute('aria-label', '已复制');
  button._copiedTimer = setTimeout(() => {
    button.classList.remove('copied');
    icon.innerHTML = SVG_COPY;
    label.textContent = button.dataset.copyLabel;
    button.setAttribute('aria-label', button.dataset.copyLabel);
  }, 1100);
}


/* ---------- 顺手记编辑（改文字 / 分类 / 备注） ---------- */
// 删除一条顺手记（ask=false 用于左滑删除）
async function deleteNote(note, ask = true) {
  if (ask) {
    const yes = await appConfirm({
      title: '删除这条顺手记？',
      message: `${noteTitle(note)}\n\n删除后 3 秒内可以撤销。`,
      confirmText: '删除',
      danger: true,
    });
    if (!yes) return;
  }
  const fresh = (await dbGetAll('notes')).find((n) => n.id === note.id) || note;
  hideUndo();
  await dbDelete('notes', fresh.id);
  await renderDetail();
  showUndo('已删除顺手记', async () => {
    await dbAdd('notes', { ...fresh }); // 连 id 一起还原
    await renderDetail();
  });
}

async function toggleNotePinned(note) {
  const fresh = (await dbGetAll('notes')).find((n) => n.id === note.id) || note;
  const before = { ...fresh };
  const wasPinned = Number(fresh.pinnedAt) > 0;
  const next = { ...fresh };
  if (wasPinned) delete next.pinnedAt;
  else next.pinnedAt = Date.now();
  hideUndo();
  await dbPut('notes', next);
  await renderDetail();
  showUndo(wasPinned ? '已取消置顶' : '已置顶', async () => {
    await dbPut('notes', before);
    await renderDetail();
  });
}

function openEditNoteModal(note) {
  state.editingNoteId = note.id;
  state.editingNoteCategory = note.category || defaultNoteCategoryName();
  state.editingNoteSubcat = note.subcategory || '';
  state.editDate = dayKey(note.date || Date.now());
  syncEditDateRows();

  state.ckDraft = Array.isArray(note.items) ? note.items.map((it) => ({ text: it.text, done: !!it.done })) : null;
  if (state.editingNoteCategory === CHECKLIST_CAT_NAME && (!state.ckDraft || !state.ckDraft.length)) {
    state.ckDraft = [{ text: '', done: false }];
  }
  $('#note-edit-title').value = noteTitle(note) || '';
  $('#note-edit-text').value = note.title ? noteBodyText(note) : '';
  $('#note-edit-remark').value = noteRemarkText(note);
  const isChecklist = state.editingNoteCategory === CHECKLIST_CAT_NAME;
  renderNoteEditCats();
  syncNoteEditItems();

  $('#note-modal').classList.remove('hidden');
  focusIfDesktop(isChecklist ? $('#note-edit-title') : $('#note-edit-text'));
}

function openEditPasswordModal(note) {
  state.editingPasswordId = note.id;
  state.editDate = dayKey(note.date || Date.now());
  syncEditDateRows();
  $('#password-edit-name').value = note.text || '';
  $('#password-edit-value').value = note.password || '';
  $('#password-edit-value').type = 'password';
  $('#password-edit-toggle').textContent = '显示';
  $('#password-edit-modal').classList.remove('hidden');
  focusIfDesktop($('#password-edit-name'));
}

function closePasswordModal() {
  $('#password-edit-modal').classList.add('hidden');
  state.editingPasswordId = null;
  $('#password-edit-name').value = '';
  $('#password-edit-value').value = '';
}

async function handleSavePassword() {
  const name = $('#password-edit-name').value.trim();
  const password = $('#password-edit-value').value;
  if (!name) { showToast('请输入密码名称', 'warning'); return; }
  if (!password) { showToast('请输入实际密码', 'warning'); return; }
  const rows = await dbGetAll('notes');
  const old = rows.find((n) => n.id === state.editingPasswordId);
  if (!old) { closePasswordModal(); return; }
  const duplicate = rows.find((n) => n.id !== old.id
    && (n.category || '') === (old.category || '')
    && normalizedPasswordName(n.text) === normalizedPasswordName(name));
  if (duplicate) {
    showToast(`已有同名密码「${name}」，直接编辑那一条即可`, 'warning', { duration: 4500 });
    return;
  }
  const next = {
    ...old,
    text: name,
    password,
    date: editedDateForSave(old.date),
  };
  delete next.bookId;
  delete next.tags;
  hideUndo();
  await dbPut('notes', next);
  closePasswordModal();
  await renderDetail();
  showUndo('已修改密码', async () => {
    await dbPut('notes', old);
    await renderDetail();
  });
}

// 编辑弹窗：项目区的显示/隐藏（分类是不是「清单」决定）
function syncNoteEditItems() {
  const wrap = $('#note-edit-items-wrap');
  const on = state.editingNoteCategory === CHECKLIST_CAT_NAME;
  if (wrap) wrap.classList.toggle('hidden', !on);
  const bodyFields = $('#note-edit-text-field');
  if (bodyFields) bodyFields.classList.toggle('hidden', on);
  if (on) renderModalChecklist();
}

// 编辑弹窗里的清单项目：勾选 / 改名 / 删除 / 加一项
function renderModalChecklist() {
  const box = $('#note-edit-items');
  if (!box || !state.ckDraft) return;
  box.innerHTML = '';
  state.ckDraft.forEach((it, i) => {
    const row = document.createElement('div');
    row.className = 'ck-row';
    row.innerHTML = `<input type="checkbox" class="ck-box"${it.done ? ' checked' : ''}>
      <input type="text" class="ck-text" value="${escapeHtml(it.text)}">
      <button type="button" class="ck-del" aria-label="删除这一项">✕</button>`;
    if (it.done) row.classList.add('done');
    row.querySelector('.ck-box').addEventListener('change', (e) => {
      it.done = e.target.checked;
      row.classList.toggle('done', it.done);
      updateCkProgress('#note-edit-ck-head', state.ckDraft);
    });
    row.querySelector('.ck-text').addEventListener('input', (e) => { it.text = e.target.value; });
    row.querySelector('.ck-del').addEventListener('click', () => { state.ckDraft.splice(i, 1); renderModalChecklist(); });
    box.appendChild(row);
  });
  updateCkProgress('#note-edit-ck-head', state.ckDraft);
}

// 弹窗里的分类 chips（顺手记分类）
function renderNoteEditCats() {
  const box = $('#note-edit-cats');
  box.innerHTML = '';
  topCatsOfType('note').forEach((c) => {
    const chip = document.createElement('button');
    chip.className = 'cat-chip' + (c.name === state.editingNoteCategory ? ' active' : '');
    chip.textContent = `${c.icon} ${c.name}`;
    chip.addEventListener('click', () => {
      state.editingNoteCategory = c.name;
      if (!subcatsOf(c.name, 'note').some((k) => k.name === state.editingNoteSubcat)) {
        state.editingNoteSubcat = '';
      }
      // 选到「清单」→ 出现项目区（没有就先给一个空项）；换成别的分类 → 收起
      if (c.name === CHECKLIST_CAT_NAME) {
        if (!state.ckDraft || !state.ckDraft.length) state.ckDraft = [{ text: '', done: false }];
      } else {
        state.ckDraft = null;
      }
      renderNoteEditCats();
      syncNoteEditItems();
    });
    box.appendChild(chip);
  });
  renderNoteEditSubcats();
}

// 编辑顺手记时的二级分类 chips
function renderNoteEditSubcats() {
  const label = $('#note-edit-subcat-label');
  const box = $('#note-edit-subcats');
  const parent = state.editingNoteCategory;
  const kids = parent ? subcatsOf(parent, 'note') : [];
  if (!kids.some((k) => k.name === state.editingNoteSubcat)) state.editingNoteSubcat = '';
  label.classList.toggle('hidden', !kids.length);
  box.classList.toggle('hidden', !kids.length);
  box.innerHTML = '';
  if (!kids.length) return;
  const mk = (name, text) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cat-chip' + ((state.editingNoteSubcat || '') === name ? ' active' : '');
    b.textContent = text;
    b.addEventListener('click', () => {
      state.editingNoteSubcat = name;
      renderNoteEditSubcats();
    });
    box.appendChild(b);
  };
  mk('', '不选');
  kids.forEach((k) => mk(k.name, k.name));
}

function closeNoteModal() {
  $('#note-modal').classList.add('hidden');
  state.editingNoteId = null;
  state.editingNoteCategory = null;
  state.editingNoteSubcat = '';
}

async function handleSaveNote() {
  const title = $('#note-edit-title').value.trim();
  const isChecklist = state.editingNoteCategory === CHECKLIST_CAT_NAME;
  const text = isChecklist ? '' : $('#note-edit-text').value.trim();
  const items = isChecklist
    ? (state.ckDraft || []).map((it) => ({ text: String(it.text || '').trim(), done: !!it.done })).filter((it) => it.text)
    : null;
  if (isChecklist && !(items && items.length)) {
    showToast('清单里先加一项再保存', 'warning');
    return;
  }
  if (!isChecklist && !title && !text) {
    showToast('写点什么再保存', 'warning');
    return;
  }

  const old = (await dbGetAll('notes')).find((n) => n.id === state.editingNoteId);
  if (!old) { closeNoteModal(); return; }

  // 旧清单可能还有独立的 text 说明。它已经没有编辑入口，但保存时不能悄悄删掉：
  // 原本已有 title → 保留旧说明数据；原本没有 title → 旧 text 已经预填成标题，text 改回占位值。
  const preservedChecklistText = old.category === CHECKLIST_CAT_NAME && String(old.title || '').trim()
    ? (String(old.text || '').trim() || '清单')
    : '清单';
  const nextDate = editedDateForSave(old.date);
  const dateDayMoved = dayKey(nextDate) !== dayKey(old.date);
  const next = {
    ...old,
    text: isChecklist ? preservedChecklistText
      : (text || (state.editingNoteCategory === REMIND_CAT_NAME ? REMIND_CAT_NAME : '')),
    category: state.editingNoteCategory || '',
    subcategory: state.editingNoteSubcat || '',
    remark: $('#note-edit-remark').value.trim(),
    date: nextDate,
  };
  delete next.bookId;
  if (title) next.title = title;
  else delete next.title;
  delete next.tags; // 老的标签字段不再使用
  if (items) {
    // **项目有增删就刷新时间**：让"今天加一样、明天加一样"的清单自然浮到最近，不用置顶
    const before = JSON.stringify((old.items || []).map((i) => i.text));
    const after = JSON.stringify(items.map((i) => i.text));
    if (before !== after && !dateDayMoved) next.date = Date.now();
    if (items.length) next.items = items; else delete next.items;
  }

  hideUndo();
  await dbPut('notes', next);
  closeNoteModal();
  await renderDetail();

  // 改了分类也是"教"系统一次：下次遇到同样的文字自动认出来
  let learned = null;
  if (next.category !== old.category) {
    learned = await learnCategoryKeyword(text || title, next.category,
      (matchCategory(text || title, 'note') || {}).name, 'note');
  }

  showUndo('已修改', async () => {
    await dbPut('notes', old);
    await unlearnKeyword(learned);
    await renderDetail();
  });
}

/* ---------- 我的页数据条数 ---------- */
function updateMineCounts(bills, notes) {
  $('#mine-counts').textContent = `记账 ${bills} 条 · 顺手记 ${notes} 条`;
  // 「全部展开」只在真的折叠过分组时才出现，平时不占位置
  $('#expand-all-row').classList.toggle('hidden', collapsedGroups.size === 0);
}

/* 「待分类」这个状态已经取消（2026-10-10）。
   老数据里还留在 pending 表里的条目，在这里并进记账，分类落到「其他」。
   - 只搬一次，用 localStorage 标记，**不升 DB 版本**（升级事务卡住会把应用整个搞挂）
   - 还是原样保留 pending 表本身：万一还有旧数据，不删表就不会触发建表升级
   - 搬之前先喊一声，免得用户发现"我那条待分类不见了" */
async function foldPendingIntoRecords() {
  let rows = [];
  try {
    rows = await dbGetAll('pending');
  } catch (err) {
    return; // 没有这张表就当没有待分类，别让启动挂掉
  }
  if (!rows.length) return;
  for (const row of rows) {
    const { id, ...data } = row; // 丢掉旧 id：两张表的 id 各自自增，直接搬会撞号
    const kind = data.kind === 'income' ? 'income' : 'expense';
    const fallback = kindFallbackName(UNKNOWN_CAT.name, kind);
    await dbAdd('records', { ...data, category: fallback, kind });
    await dbDelete('pending', row.id);
  }
  showUndo(`已把 ${rows.length} 条「待分类」并进记账（分类：其他）`, null, { noUndo: true });
}

// fmtAmount 在 js/core.js

/* ---------- 分类管理页渲染（支出 / 收入 / 顺手记 三组） ---------- */
const expandedSubcats = new Set();

function categoryGroupCollapsed(group) {
  return prefs.getValue(`cat-group-${group}-collapsed`, '0') === '1';
}

function setCategoryGroupCollapsed(group, collapsed) {
  prefs.setValue(`cat-group-${group}-collapsed`, collapsed ? '1' : '0');
  const box = document.querySelector(`.cat-group[data-cat-group="${group}"]`);
  const btn = box ? box.querySelector('.cat-group-toggle') : null;
  if (box) box.classList.toggle('collapsed', collapsed);
  if (btn) {
    btn.setAttribute('aria-expanded', String(!collapsed));
    btn.setAttribute('aria-label', `${collapsed ? '展开' : '收起'}${group === 'note' ? '顺手记' : (group === 'income' ? '收入' : '支出')}分类`);
  }
}

function syncCategoryGroupCollapsed() {
  ['expense', 'income', 'note'].forEach((group) => {
    setCategoryGroupCollapsed(group, categoryGroupCollapsed(group));
  });
}

async function renderCategories(entries) {
  await loadCategories();
  let bills = entries && entries.bills;
  let notes = entries && entries.notes;
  if (!Array.isArray(bills) || !Array.isArray(notes)) {
    [bills, notes] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
  }
  const recordCounts = Core.categoryRecordCounts(bills, notes);
  // 记账那套拆成支出 / 收入两组，顺手记单独一组
  renderCategoryGroup('expense', '#cat-list-expense', '#cat-empty-expense', recordCounts);
  renderCategoryGroup('income', '#cat-list-income', '#cat-empty-income', recordCounts);
  renderCategoryGroup('note', '#cat-list-note', '#cat-empty-note', recordCounts);
  // 每组各有多少个，直接写在标题后面，不用数
  $('#cat-count-expense').textContent = `${topCatsOfKind('expense').length} 个`;
  $('#cat-count-income').textContent = `${topCatsOfKind('income').length} 个`;
  $('#cat-count-note').textContent = `${topCatsOfType('note').length} 个`;
  syncCategoryGroupCollapsed();
  renderTagRows(); // 记录页的快捷标签跟着分类一起刷新
}

// 渲染一组分类：顶级分类 + 缩进的二级分类（关键词是底层识别能力，不展示）
// group 传 'note' = 顺手记那套；传 'expense' / 'income' = 记账那套里的收支
function renderCategoryGroup(group, listSel, emptySel, recordCounts) {
  const all = group === 'note' ? catsOfType('note') : catsOfKind(group);
  const parents = all.filter((c) => !c.parent).sort((a, b) => (a.order || 0) - (b.order || 0));
  const box = $(listSel);
  box.innerHTML = '';
  $(emptySel).style.display = parents.length ? 'none' : 'block';

  parents.forEach((cat) => {
    const kids = all.filter((c) => c.parent === cat.name)
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    const expanded = expandedSubcats.has(cat.name);
    const parentCount = recordCounts ? recordCounts.top(group, cat.name) : 0;
    box.appendChild(categoryRow(cat, false, kids.length, expanded, parentCount));
    if (expanded) {
      kids.forEach((kid) => box.appendChild(categoryRow(
        kid,
        true,
        0,
        false,
        recordCounts ? recordCounts.sub(group, cat.name, kid.name) : 0
      )));
    }
  });
}

// 一行分类：顶级分类带「+ 子分类」，二级分类缩进 + ↳ 标记
function categoryRow(cat, isSub, subCount = 0, expanded = false, recordCount = 0) {
  const item = document.createElement('div');
  item.className = 'list-item' + (isSub ? ' sub-item' : '');
  item.dataset.id = cat.id;
  const titleHtml = `<div class="cat-title-row">
      <div class="cat-name-wrap">
        <div class="item-title">${escapeHtml(cat.name)}</div>
        ${cat.passwordForm ? '<span class="cat-password-badge">🔐 密码</span>' : ''}
        <span class="cat-record-count">${recordCount} 条</span>
      </div>
      ${isSub || !subCount ? '' : `<button type="button" class="subcat-toggle${expanded ? '' : ' collapsed'}"
          data-id="${cat.id}" aria-expanded="${expanded}"
          aria-label="${expanded ? '收起' : '展开'}${escapeHtml(cat.name)}的子分类">
          ${SVG_CARET}<span>${subCount}</span>
        </button>`}
    </div>`;
  item.innerHTML = `
    <div class="item-icon">${isSub ? '↳' : escapeHtml(cat.icon)}</div>
    <div class="item-main">${titleHtml}</div>
    <div class="item-actions">
      ${isSub ? '' : iconBtn('add-subcat', '添加子分类', SVG_PLUS, cat.id)}
      ${iconBtn('edit-cat', '编辑', SVG_EDIT, cat.id)}
      ${iconBtn('danger del-cat', '删除', SVG_TRASH, cat.id)}
    </div>`;
  return item;
}

// 事件委托：整个「我的」页绑一次，添加 / 编辑 / 删除分类都走这里
// （其它按钮没有 data-id，Number 出来是 NaN，find 匹配不到，自然会被忽略）
$('#page-mine').addEventListener('click', async (e) => {
  const addBtn = e.target.closest('.add-cat-btn');
  if (addBtn) {
    const group = addBtn.dataset.type === 'note' ? 'note' : addBtn.dataset.kind;
    setCategoryGroupCollapsed(group, false);
    openEditCategoryModal(null, addBtn.dataset.type, addBtn.dataset.kind);
    return;
  }

  const groupToggle = e.target.closest('.cat-group-toggle');
  if (groupToggle) {
    const group = groupToggle.dataset.catGroupToggle;
    const box = groupToggle.closest('.cat-group');
    setCategoryGroupCollapsed(group, !box.classList.contains('collapsed'));
    return;
  }

  const target = e.target.closest('button');
  if (!target) return;

  const id = Number(target.dataset.id);
  const cat = CATEGORIES.find((c) => c.id === id);
  if (!cat) return;

  if (target.classList.contains('subcat-toggle')) {
    if (expandedSubcats.has(cat.name)) expandedSubcats.delete(cat.name);
    else expandedSubcats.add(cat.name);
    await renderCategories();
  } else if (target.classList.contains('add-subcat')) {
    openEditCategoryModal(null, cat.type || 'expense', cat.kind || 'expense', cat.name);
  } else if (target.classList.contains('edit-cat')) {
    openEditCategoryModal(cat);
  } else if (target.classList.contains('del-cat')) {
    await removeCategoryWithEntries(cat);
  }
});

/* —— 改名 / 删除时，已记下的条目跟着走，不能丢 —— */
// 改名：把已经记下的条目里的分类名一起改掉
async function renameCategoryEntries(oldName, newName, type) {
  const store = type === 'note' ? 'notes' : 'records';
  const rows = await dbGetAll(store);
  for (const row of rows.filter((r) => r.category === oldName)) {
    await dbPut(store, { ...row, category: newName });
  }
}

// 父分类改名：子分类的 parent 跟着改
async function renameChildParents(oldName, newName, type) {
  const kids = CATEGORIES.filter((c) => c.parent === oldName && (c.type || 'expense') === type);
  for (const kid of kids) await saveCategory({ ...kid, parent: newName });
}

// 二级分类改名：只改「这个父分类下、带这个 subcategory」的条目
async function renameSubcategoryEntries(parent, oldName, newName, type) {
  const store = type === 'note' ? 'notes' : 'records';
  const rows = await dbGetAll(store);
  for (const row of rows.filter((r) => r.category === parent && r.subcategory === oldName)) {
    await dbPut(store, { ...row, subcategory: newName });
  }
}

// 删除顺手记分类时，条目落到哪个分类（优先「其他」）
function noteFallbackName(excludeName) {
  const rest = topCatsOfType('note').filter((c) => c.name !== excludeName);
  const other = rest.find((c) => c.name === '其他');
  // 一个都不剩时保留原名，宁可留个"孤儿分类"，也别把条目变成没分类
  return (other || rest[0] || { name: excludeName }).name;
}

// 删除记账分类时，条目落到哪个分类：**同一收支里**优先「其他」，没有就取第一个。
// 收入和支出各找各的——支出的条目不能因为「其他」是收入分类就跳过去。
function kindFallbackName(excludeName, kind) {
  const rest = topCatsOfKind(kind === 'income' ? 'income' : 'expense').filter((c) => c.name !== excludeName);
  const other = rest.find((c) => c.name === '其他' || c.name === '其他收入');
  return (other || rest[0] || { name: excludeName }).name;
}

// 删除分类：受影响的条目不能丢
// 记账 → 落到「其他」（原来是挪进「待分类」，那个概念已经取消了）；顺手记 → 落到「其他」
async function removeCategoryWithEntries(cat) {
  const type = cat.type || 'expense';
  const isSub = !!cat.parent;
  const kids = isSub ? [] : CATEGORIES
    .filter((c) => c.parent === cat.name && (c.type || 'expense') === type);
  let tip;
  if (isSub) {
    tip = '已有的记录不会删除，只会去掉这个二级分类，仍然归在父分类下。';
  } else if (kids.length) {
    tip = `已有的记录不会删除，会移到「其他」；它的 ${kids.length} 个二级分类也会一起删除。`;
  } else {
    tip = type === 'note'
      ? '已有的顺手记不会删除，会移到「其他」分类。'
      : '已有的账目不会删除，会移到「其他」分类。';
  }
  const yes = await appConfirm({
    title: `删除分类「${cat.name}」？`,
    message: `${tip}\n\n删除后 3 秒内可以撤销。`,
    confirmText: '删除',
    danger: true,
  });
  if (!yes) return;

  hideUndo();
  const moved = []; // 供撤销还原

  // 二级分类：只清掉 subcategory，父分类保留
  if (isSub) {
    const store = type === 'note' ? 'notes' : 'records';
    const rows = (await dbGetAll(store))
      .filter((r) => r.category === cat.parent && r.subcategory === cat.name);
    for (const row of rows) {
      await dbPut(store, { ...row, subcategory: '' });
      moved.push({ store, data: row });
    }
    await deleteCategory(cat.id);
    await renderCategories();
    showUndo('已删除二级分类', async () => {
      await saveCategory(cat);
      for (const m of moved) await dbPut(m.store, m.data);
      await renderCategories();
    });
    return;
  }

  // 顶级分类：记录（含所有二级分类下的）移动到兜底分类
  if (type === 'expense') {
    const fallback = kindFallbackName(cat.name, cat.kind);
    const rows = await dbGetAll('records');
    for (const row of rows.filter((r) => r.category === cat.name)) {
      await dbPut('records', { ...row, category: fallback, subcategory: '' });
      moved.push({ store: 'records', data: row }); // 存改动前的样子，撤销才能还原
    }
  } else {
    const fallback = noteFallbackName(cat.name);
    const rows = await dbGetAll('notes');
    for (const row of rows.filter((n) => n.category === cat.name)) {
      await dbPut('notes', { ...row, category: fallback, subcategory: '' });
      moved.push({ store: 'notes', data: row }); // 存改动前的样子，撤销才能还原
    }
  }

  for (const kid of kids) await deleteCategory(kid.id);
  await deleteCategory(cat.id);
  await renderCategories();

  showUndo('已删除分类', async () => {
    await saveCategory(cat);
    for (const kid of kids) await saveCategory(kid);
    for (const m of moved) {
      if (m.store === 'records') await dbPut('records', m.data);
      else await dbPut('notes', m.data);
    }
    await renderCategories();
  });
}

// 打开编辑/添加分类弹窗；type 只在新增时用来决定加到哪一组
function openEditCategoryModal(cat = null, type = 'expense', kind = 'expense', parent = '') {
  state.editingCatId = cat ? cat.id : null;
  state.editingCatType = cat ? (cat.type || 'expense') : type;
  state.editingCatKind = cat ? (cat.kind || 'expense') : (type === 'note' ? null : kind);
  state.editingCatParent = cat ? (cat.parent || '') : (parent || '');
  state.editingCatPassword = !!(cat && (cat.type || 'expense') === 'note'
    && !cat.parent && cat.passwordForm === true);

  const modal = $('#cat-modal');
  const title = modal.querySelector('.modal-title');
  const nameInput = $('#cat-name-input');
  const iconInput = $('#cat-icon-input');
  const isNote = state.editingCatType === 'note';
  const isSub = !!state.editingCatParent;

  if (cat) {
    title.textContent = isSub ? '编辑二级分类' : (isNote ? '编辑顺手记分类' : '编辑记账分类');
    nameInput.value = cat.name;
    iconInput.value = cat.icon;
  } else {
    title.textContent = isSub ? '添加二级分类'
      : (isNote ? '添加顺手记分类' : (kind === 'income' ? '添加收入分类' : '添加支出分类'));
    nameInput.value = '';
    iconInput.value = '';
  }

  // 二级分类继承父分类的图标和收支属性，这两块都藏起来
  $('#cat-parent-hint').classList.toggle('hidden', !isSub);
  $('#cat-parent-hint').textContent = isSub ? `父分类：${state.editingCatParent}` : '';
  $('#cat-icon-field').classList.toggle('hidden', isSub);
  $('#cat-password-field').classList.toggle('hidden', !(isNote && !isSub));
  syncCatPasswordToggle();
  renderCatKindChips(isNote || isSub);

  // 打开时直接翻到当前图标所在的那一组，一眼能看到选的是哪个
  activeIconGroup = groupIndexOfIcon(iconInput.value.trim());
  renderIconPicker(iconInput.value.trim());
  modal.classList.remove('hidden');
  focusIfDesktop(nameInput);
}

function syncCatPasswordToggle() {
  const btn = $('#cat-password-toggle');
  if (!btn) return;
  btn.setAttribute('aria-checked', String(!!state.editingCatPassword));
  btn.classList.toggle('active', !!state.editingCatPassword);
}

// 弹窗里的「类型：支出 / 收入」。顺手记分类没有收支之分，整块藏起来。
function renderCatKindChips(isNote) {
  const field = $('#cat-kind-field');
  field.classList.toggle('hidden', !!isNote);
  if (isNote) return;
  const box = $('#cat-kind-chips');
  box.innerHTML = '';
  [['expense', '支出'], ['income', '收入']].forEach(([kind, label]) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'cat-chip' + (state.editingCatKind === kind ? ' active' : '');
    chip.textContent = label;
    chip.addEventListener('click', () => {
      state.editingCatKind = kind;
      renderCatKindChips(false);
    });
    box.appendChild(chip);
  });
}

// 常用图标网格：点一下就把这个图标填进去
// 分组切换用的标签条（横向可滑）+ 当前分组的图标网格
function renderIconPicker(selected) {
  const tabs = $('#icon-tabs');
  tabs.innerHTML = '';
  ICON_GROUPS.forEach((group, i) => {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'icon-tab' + (i === activeIconGroup ? ' active' : '');
    tab.textContent = group.name;
    tab.addEventListener('click', () => {
      if (i === activeIconGroup) return;
      activeIconGroup = i;
      // 切组时保留输入框里已有的图标，只换下面铺的那一片
      renderIconPicker($('#cat-icon-input').value.trim());
    });
    tabs.appendChild(tab);
  });
  // 选中的标签滑进可视区，免得在小屏上被挡住
  const active = tabs.querySelector('.icon-tab.active');
  if (active && active.scrollIntoView) {
    try { active.scrollIntoView({ block: 'nearest', inline: 'center' }); } catch (e) { /* 忽略 */ }
  }
  renderIconGrid(selected);
  renderIconSuggestions(selected);
}

// 只画当前这一组的图标
function renderIconGrid(selected) {
  const group = ICON_GROUPS[activeIconGroup] || ICON_GROUPS[0];
  const box = $('#icon-grid');
  box.innerHTML = '';
  group.icons.forEach((ic) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-chip' + (ic === selected ? ' active' : '');
    btn.textContent = ic;
    btn.addEventListener('click', () => {
      $('#cat-icon-input').value = ic;
      box.querySelectorAll('.icon-chip').forEach((el) => el.classList.remove('active'));
      btn.classList.add('active');
    });
    box.appendChild(btn);
  });
}

// 根据「分类名称」给一排推荐图标，放在分组标签上面
function suggestIconsForName(name) {
  const n = String(name || '').trim();
  if (!n) return [];
  const out = [];
  ICON_SUGGESTIONS.forEach((rule) => {
    if (!rule.keys.some((k) => n.indexOf(k) >= 0)) return;
    rule.icons.forEach((ic) => { if (out.indexOf(ic) < 0) out.push(ic); });
  });
  return out.slice(0, 12);
}

function renderIconSuggestions(selected) {
  const wrap = $('#icon-suggest');
  const box = $('#icon-suggest-grid');
  if (!wrap || !box) return;
  const name = $('#cat-name-input').value.trim();
  const icons = suggestIconsForName(name);
  wrap.classList.toggle('hidden', !icons.length);
  if (!icons.length) {
    box.innerHTML = '';
    $('#icon-suggest-title').textContent = '';
    return;
  }
  $('#icon-suggest-title').textContent = `根据「${name}」推荐`;
  box.innerHTML = '';
  icons.forEach((ic) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-chip' + (ic === selected ? ' active' : '');
    btn.textContent = ic;
    btn.addEventListener('click', () => {
      $('#cat-icon-input').value = ic;
      syncIconHighlight(ic);
    });
    box.appendChild(btn);
  });
}

// 手输 emoji 时只改高亮，不重建网格（重建会把滚动位置和选中分组冲掉）
function syncIconHighlight(value) {
  document.querySelectorAll('#icon-grid .icon-chip, #icon-suggest-grid .icon-chip').forEach((el) => {
    el.classList.toggle('active', el.textContent === value);
  });
}

// 分类名称一变就重算推荐；绑定放在顶层，不等数据库初始化完也能用
$('#cat-name-input').addEventListener('input', () => {
  renderIconSuggestions($('#cat-icon-input').value.trim());
});

// 关闭分类弹窗
function closeCategoryModal() {
  $('#cat-modal').classList.add('hidden');
  state.editingCatId = null;
  state.editingCatType = null;
  state.editingCatParent = '';
  state.editingCatPassword = false;
}

// 保存分类
async function handleSaveCategory() {
  const isSub = !!state.editingCatParent;
  const name = $('#cat-name-input').value.trim();
  const icon = $('#cat-icon-input').value.trim();

  if (!name) { showToast('请输入分类名称', 'warning'); return; }
  if (!isSub && !icon) { showToast('选一个图标吧', 'warning'); return; }
  if (name === UNKNOWN_CAT.name) { showToast('「待分类」是系统保留名称，换一个吧', 'warning'); return; }
  if (isSub && name === state.editingCatParent) { showToast('二级分类名不能和父分类一样', 'warning'); return; }

  if (state.editingCatId) {
    // 编辑：关键词不展示也不修改，原样保留；改了名字就把已有条目一起改
    const cat = CATEGORIES.find((c) => c.id === state.editingCatId);
    if (!cat) return;
    const type = cat.type || 'expense';
    const parent = cat.parent || '';
    const scope = parent ? subcatsOf(parent, type) : topCatsOfType(type);
    if (cat.name !== name && scope.some((c) => c.id !== cat.id && c.name === name)) {
      showToast('这个分类名已经有了', 'warning');
      return;
    }
    const before = { ...cat, keywords: [...(cat.keywords || [])] };
    const wantPassword = type === 'note' && !parent && !!state.editingCatPassword;
    if (type === 'note' && !parent && wantPassword !== !!cat.passwordForm) {
      const notesInCat = (await dbGetAll('notes')).filter((row) => row.category === cat.name);
      if (!wantPassword) {
        const passwordCount = notesInCat.filter((row) => typeof row.password === 'string' && row.password.length).length;
        if (passwordCount) {
          showToast(`这个分类里还有 ${passwordCount} 条密码，先移走或删除后再关闭密码模式`, 'warning', { duration: 5200 });
          return;
        }
      } else if (notesInCat.length) {
        const yes = await appConfirm({
          title: '启用密码模式？',
          message: `这个分类下已有 ${notesInCat.length} 条普通顺手记。启用后会按密码记录展示，没有实际密码的会提示补录。`,
          confirmText: '启用',
        });
        if (!yes) return;
      }
    }
    // 父分类换图标时，二级分类继承的图标也要跟着换；撤销时要能还原
    const kidsBefore = parent ? [] : CATEGORIES
      .filter((c) => c.parent === cat.name && (c.type || 'expense') === type)
      .map((c) => ({ ...c }));
    hideUndo();
    // 顺手记分类没有收支之分，别给它塞 kind
    const nextKind = type === 'note' ? undefined : (state.editingCatKind || cat.kind || 'expense');
    const nextIcon = parent ? cat.icon : icon;
    const nextCat = {
      ...cat,
      name,
      icon: nextIcon,
      kind: nextKind,
    };
    delete nextCat.passwordForm;
    delete nextCat.customPassword;
    if (type === 'note' && !parent) {
      nextCat.customPassword = !!wantPassword;
      if (wantPassword) nextCat.passwordForm = true;
    }
    await saveCategory(nextCat);
    if (!parent && before.name !== name && expandedSubcats.has(before.name)) {
      expandedSubcats.delete(before.name);
      expandedSubcats.add(name);
    }
    if (before.name !== name) {
      if (parent) {
        await renameSubcategoryEntries(parent, before.name, name, type);
      } else {
        await renameCategoryEntries(before.name, name, type);
        await renameChildParents(before.name, name, type);
      }
    }
    if (!parent && icon && icon !== before.icon) {
      for (const kid of kidsBefore) await saveCategory({ ...kid, icon, parent: name });
    }
    closeCategoryModal();
    await renderCategories();
    showUndo(before.name === name ? '已更新分类' : `已把「${before.name}」改为「${name}」`, async () => {
      await saveCategory(before);
      if (before.name !== name) {
        if (parent) {
          await renameSubcategoryEntries(parent, name, before.name, type);
        } else {
          await renameCategoryEntries(name, before.name, type);
          await renameChildParents(name, before.name, type);
        }
      }
      for (const kid of kidsBefore) await saveCategory(kid);
      await renderCategories();
    });
    return;
  }

  // 新增：记下新 id，撤销时把它删掉
  const type = state.editingCatType || 'expense';
  const parent = state.editingCatParent || '';
  const kind = type === 'note' ? undefined : (state.editingCatKind || 'expense');
  const scope = parent ? subcatsOf(parent, type) : topCatsOfType(type);
  if (scope.some((c) => c.name === name)) { showToast('这个分类名已经有了', 'warning'); return; }

  const parentCat = parent
    ? CATEGORIES.find((c) => !c.parent && c.name === parent && (c.type || 'expense') === type)
    : null;

  const newCat = {
    name,
    icon: parent ? (parentCat ? parentCat.icon : '') : icon,
    keywords: [], // 关键词是底层识别能力，界面上不暴露
    order: scope.reduce((max, c) => Math.max(max, c.order || 0), 0) + 1,
    type,
  };
  if (parent) newCat.parent = parent;
  if (type !== 'note') newCat.kind = kind;
  if (type === 'note' && !parent) {
    newCat.customPassword = !!state.editingCatPassword;
    if (state.editingCatPassword) newCat.passwordForm = true;
  }
  hideUndo();
  const newId = await saveCategory(newCat);
  if (parent) {
    expandedSubcats.add(parent);
    setCategoryGroupCollapsed(type === 'note' ? 'note' : (kind || 'expense'), false);
  }
  if (!parent) await placeCategoryBeforeOther(newId, type, kind);
  closeCategoryModal();
  await renderCategories();
  showUndo('已添加分类', async () => {
    await deleteCategory(newId);
    await renderCategories();
  });
}

/* ---------- 8.5 列表行左滑删除 ---------- */
let rowSwipeSuppress = false; // 拖动结束后紧跟的那次 click 要忽略，免得又打开编辑弹窗

// 按住一条记录往左拖超过 70px 就删掉它（删除后照样有 3 秒撤销）
function enableSwipeDelete(listSel, findItem, doDelete) {
  const box = $(listSel);
  let row = null;
  let startX = 0;
  let startY = 0;
  let dx = 0;
  let dragging = false;
  let hint = null; // 左滑时露出来的那条红色「删除」

  // 提示条挂在行的父容器上：行往左滑，它留在原位置，正好填满让出来的空白
  const showHint = (r) => {
    const parent = r.parentElement;
    if (!parent) return null;
    if (getComputedStyle && getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
    const el = document.createElement('div');
    el.className = 'swipe-hint';
    el.textContent = '删除';
    el.style.top = r.offsetTop + 'px';
    el.style.height = r.offsetHeight + 'px';
    el.style.width = '0px';
    parent.appendChild(el);
    return el;
  };

  const hideHint = () => {
    if (hint && hint.remove) hint.remove();
    hint = null;
  };

  const clearRow = () => {
    if (row) {
      const r = row;
      r.style.transition = 'transform .18s ease';
      r.style.transform = '';
      r.classList.remove('swiping');
      setTimeout(() => { r.style.transition = ''; }, 220);
    }
    row = null;
    dragging = false;
    hideHint();
  };

  box.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button, select, input')) return; // 点在按钮/下拉上不参与滑动
    const r = e.target.closest('.list-item');
    if (!r) return;
    row = r;
    startX = e.clientX;
    startY = e.clientY;
    dx = 0;
    dragging = false;
    r.style.transition = 'none';
  });

  box.addEventListener('pointermove', (e) => {
    if (!row) return;
    const mx = e.clientX - startX;
    const my = e.clientY - startY;
    if (!dragging) {
      // 竖着划（或者没划过 12px）就交给页面滚动，不算滑动删除
      if (Math.abs(mx) < 12 || Math.abs(mx) <= Math.abs(my)) return;
      dragging = true;
      row.classList.add('swiping');
      hint = showHint(row);
      if (row.setPointerCapture) {
        try { row.setPointerCapture(e.pointerId); } catch (err) { /* 合成事件没有真实 pointerId，忽略 */ }
      }
    }
    dx = Math.min(0, mx);
    row.style.transform = `translateX(${dx}px)`;
    if (hint) {
      hint.style.width = Math.abs(dx) + 'px';
      hint.classList.toggle('over', Math.abs(dx) >= 70);
    }
  });

  const finish = async () => {
    if (!row) return;
    const r = row;
    const moved = dx;
    const dragged = dragging;
    clearRow();
    if (dragged) {
      rowSwipeSuppress = true;
      setTimeout(() => { rowSwipeSuppress = false; }, 60);
    }
    if (dragged && moved < -70) {
      const item = findItem(r);
      if (item) await doDelete(item);
    }
  };

  box.addEventListener('pointerup', finish);
  box.addEventListener('pointercancel', finish);
  box.addEventListener('pointerleave', finish);
}

/* ---------- 8.6 统计页范围切换（明细页不再有「按时间 / 按分类」） ---------- */
const STATS_RANGE_ORDER = ['today', 'week', 'thisMonth', 'lastMonth'];
let statsRangeAnimating = false;

function syncSortButtons() {
  document.querySelectorAll('.sort-switch').forEach((box) => {
    box.querySelectorAll('.sort-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.range === state.statsRange);
    });
  });
  const dayBtn = $('#stats-day-btn');
  if (dayBtn) {
    dayBtn.textContent = state.statsRange === 'day' && state.statsDay
      ? fmtRangeCompact(state.statsDay, state.statsEndDay || state.statsDay)
      : '选择日期';
  }
}

document.querySelectorAll('.sort-switch').forEach((box) => {
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('.sort-btn');
    if (!btn) return;
    if (btn.dataset.range === 'day') {
      openStatsDateSheet();
      return;
    }
    const fromIdx = STATS_RANGE_ORDER.indexOf(state.statsRange);
    const toIdx = STATS_RANGE_ORDER.indexOf(btn.dataset.range);
    changeStatsRange(btn.dataset.range, {
      animate: true,
      direction: toIdx >= fromIdx ? 1 : -1,
    });
  });
});

async function applyStatsRange(nextRange, { animate = false } = {}) {
  state.statsRange = nextRange;
  state.statsDay = 0;
  state.statsEndDay = 0;
  syncSortButtons();
  syncStatsCarouselLayout(animate);
}

function changeStatsRange(nextRange, { animate = false, direction = 1, swipeDistance = 0 } = {}) {
  if (!STATS_RANGE_ORDER.includes(nextRange) || nextRange === state.statsRange) return;
  if (statsRangeAnimating) return;
  const reduceMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate || reduceMotion) {
    applyStatsRange(nextRange, { animate: false });
    return;
  }

  statsRangeAnimating = true;
  applyStatsRange(nextRange, { animate: true }).then(() => {
    setTimeout(() => {
      statsRangeAnimating = false;
    }, 290);
  }).catch(() => {
    statsRangeAnimating = false;
  });
}

/* ---------- 8.7 明细页筛选：类型（一级）+ 时间 / 分类（筛选面板） ---------- */
const LOCAL_DAY_MS = 86400000;

// 类型分段：支出 / 收入 / 顺手记
const DETAIL_TYPE_ORDER = ['all', 'expense', 'income', 'notes'];
let detailTypeAnimating = false;

$('#type-switch').addEventListener('click', (e) => {
  const btn = e.target.closest('.type-btn');
  if (!btn) return;
  if (state.searchMode) {
    setSearchType(btn.dataset.type);
    return;
  }
  const fromIdx = DETAIL_TYPE_ORDER.indexOf(state.detailType);
  const toIdx = DETAIL_TYPE_ORDER.indexOf(btn.dataset.type);
  changeDetailType(btn.dataset.type, {
    animate: true,
    direction: toIdx >= fromIdx ? 1 : -1,
  });
});

function syncTypeButtons() {
  const active = state.searchMode ? state.searchType : state.detailType;
  const labels = { all: '全部', expense: '支出', income: '收入', notes: '顺手记' };
  document.querySelectorAll('#type-switch .type-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.type === active);
    if (!state.searchMode) b.textContent = labels[b.dataset.type];
  });
}

function setSearchType(type) {
  if (['all', 'expense', 'income', 'notes'].indexOf(type) < 0) return;
  state.searchType = type;
  if (type === 'all') state.searchCategory = '';
  else if (state.searchCategory && !detailCatsForType(type).some((c) => c.name === state.searchCategory)) {
    state.searchCategory = '';
  }
  syncTypeButtons();
  syncDetailFilterLabel();
  syncFilterSheet();
  renderGlobalSearchResults(state.detailSearch);
  syncSearchTypeIndicator(true);
}

function syncSearchTypeIndicator(animate = false) {
  requestAnimationFrame(() => {
    const box = $('#type-switch');
    const buttons = [...box.querySelectorAll('.type-btn')]
      .filter((button) => getComputedStyle(button).display !== 'none');
    const index = buttons.findIndex((button) => button.dataset.type === state.searchType);
    if (index >= 0) setSwitchIndicator(box, index, animate);
  });
}

async function applyDetailType(nextType, { animate = false, resetScroll = true } = {}) {
  storeActiveDetailFilter();
  state.detailSearch = '';
  state.detailType = nextType;
  loadStoredDetailFilter(nextType);
  state.detailTypeManual = true; // 手动选过就以他为准，别再被"最近一条记录"带跑
  prefs.setValue('detail-type', nextType);
  // 换类型后，原来选的分类可能不属于这一组（比如餐饮 → 收入），自动回到「全部分类」
  if (!(state.detailCategoryGroup && state.detailCategoryGroup.length)
      && state.detailCategory
      && !detailCatsForType().some((c) => c.name === state.detailCategory)) {
    state.detailCategory = '';
    state.detailSubcategory = '';
    state.detailCategoryGroup = [];
    state.detailSearch = '';
  }
  storeActiveDetailFilter();
  syncTypeButtons();
  syncDetailSearchBar(nextType);
  renderAllDetailPanes({ sync: false });
  syncDetailCarouselLayout(animate);
  if (resetScroll) window.scrollTo({ top: 0 });
}

function changeDetailType(nextType, {
  animate = false,
  direction = 1,
  swipeDistance = 0,
  resetScroll = true,
} = {}) {
  if (!DETAIL_TYPE_ORDER.includes(nextType) || nextType === state.detailType) return;
  if (detailTypeAnimating) return;
  const reduceMotion = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!animate || reduceMotion) {
    applyDetailType(nextType, { animate: false, resetScroll });
    return;
  }

  detailTypeAnimating = true;
  applyDetailType(nextType, { animate: true, resetScroll }).then(() => {
    setTimeout(() => {
      detailTypeAnimating = false;
    }, 290);
  }).catch(() => {
    detailTypeAnimating = false;
  });
}

// 当前类型对应的分类（支出 / 收入 / 顺手记）
function detailCatsForType(type = state.detailType) {
  if (type === 'all') return [];
  return type === 'notes' ? topCatsOfType('note') : topCatsOfKind(type);
}

// 具体某天的短标签；跨年时带年份
function fmtDayShort(ts) {
  const d = new Date(ts);
  const now = new Date();
  return d.getFullYear() === now.getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

function fmtMonthDayCompact(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function fmtRangeShort(start, end) {
  if (!end || dayKey(start) === dayKey(end)) return fmtDayShort(start);
  return `${fmtDayShort(start)}—${fmtDayShort(end)}`;
}

function fmtRangeCompact(start, end) {
  const now = new Date();
  const a = new Date(start);
  if (!end || dayKey(start) === dayKey(end)) {
    return a.getFullYear() === now.getFullYear()
      ? `${a.getMonth() + 1}/${a.getDate()}`
      : `${String(a.getFullYear()).slice(-2)}/${a.getMonth() + 1}/${a.getDate()}`;
  }
  const b = new Date(end);
  const sameYear = a.getFullYear() === b.getFullYear();
  const wholeYear = sameYear
    && a.getMonth() === 0 && a.getDate() === 1
    && b.getMonth() === 11 && b.getDate() === 31;
  if (wholeYear) return `${a.getFullYear()}年`;
  const monthEnd = new Date(b.getFullYear(), b.getMonth() + 1, 0).getDate();
  const wholeMonths = a.getDate() === 1 && b.getDate() === monthEnd;
  if (sameYear && a.getMonth() === b.getMonth()) {
    if (wholeMonths) return `${a.getMonth() + 1}月`;
    return `${a.getMonth() + 1}/${a.getDate()}–${b.getDate()}`;
  }
  if (sameYear) {
    if (wholeMonths) return `${a.getMonth() + 1}–${b.getMonth() + 1}月`;
    return `${a.getMonth() + 1}/${a.getDate()}–${b.getMonth() + 1}/${b.getDate()}`;
  }
  if (a.getMonth() === 0 && a.getDate() === 1 && b.getMonth() === 11 && b.getDate() === 31) {
    return `${a.getFullYear()}–${b.getFullYear()}`;
  }
  return `${String(a.getFullYear()).slice(-2)}/${a.getMonth() + 1}–${String(b.getFullYear()).slice(-2)}/${b.getMonth() + 1}`;
}

// 筛选入口上直接写清当前状态：本月 / 11月3日 · 餐饮
function syncDetailFilterLabel() {
  const el = $('#detail-filter-label');
  if (!el) return;
  const range = state.searchMode ? state.searchRange : state.detailRange;
  const day = state.searchMode ? state.searchDay : state.detailDay;
  const endDay = state.searchMode ? state.searchEndDay : state.detailEndDay;
  const category = state.searchMode ? state.searchCategory : state.detailCategory;
  const subcategory = state.searchMode ? '' : state.detailSubcategory;
  let time = Core.RANGE_LABELS[range] || '全部';
  if (range === 'day' && day) {
    time = fmtRangeShort(day, endDay || day);
  }
  const categoryLabel = category
    ? `${category}${subcategory ? ` · ${subcategory === NO_SUBCATEGORY_FILTER ? '未选子分类' : subcategory}` : ''}`
    : '';
  el.textContent = categoryLabel ? `${time} · ${categoryLabel}` : time;
  const btn = $('#detail-filter-btn');
  if (btn) btn.classList.toggle('active', range !== 'all' || !!category);
}

// 今天 / 昨天 本质上也是"某一天"，这里统一算成高亮哪个 chip
function activeTimeChip() {
  const range = state.searchMode ? state.searchRange : state.detailRange;
  const day = state.searchMode ? state.searchDay : state.detailDay;
  const endDay = state.searchMode ? state.searchEndDay : state.detailEndDay;
  if (range !== 'day') return range;
  if (endDay && dayKey(endDay) !== dayKey(day)) return 'pick';
  const off = Math.round((dayKey(Date.now()) - day) / LOCAL_DAY_MS);
  if (off === 0) return 'today';
  if (off === 1) return 'yesterday';
  return 'pick';
}

function syncFilterSheet() {
  const active = activeTimeChip();
  document.querySelectorAll('#filter-time-chips .filter-chip').forEach((b) => {
    b.classList.toggle('active', b.dataset.range === active);
  });
  const pick = $('#filter-pick-date');
  if (pick) {
    const day = state.searchMode ? state.searchDay : state.detailDay;
    const endDay = state.searchMode ? state.searchEndDay : state.detailEndDay;
    pick.textContent = active === 'pick' && day
      ? fmtRangeShort(day, endDay || day)
      : '选择日期…';
  }

  const catSec = $('#filter-cat-sec');
  const box = $('#filter-cat-chips');
  if (!box) return;
  const showCategories = state.searchMode
    ? state.searchType !== 'all'
    : state.detailType !== 'all';
  if (catSec) catSec.classList.toggle('hidden', !showCategories);
  box.innerHTML = '';
  if (!showCategories) return;
  const type = state.searchMode ? state.searchType : state.detailType;
  const activeCategory = state.searchMode ? state.searchCategory : state.detailCategory;
  const mk = (name, label) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'filter-chip';
    b.dataset.cat = name;
    b.textContent = label;
    b.classList.toggle('active', (activeCategory || '') === name);
    box.appendChild(b);
  };
  mk('', '全部分类');
  detailCatsForType(type).forEach((c) => mk(c.name, `${c.icon} ${c.name}`));
}

function setDetailFilter(patch) {
  if (patch.range !== undefined) state.detailRange = patch.range;
  if (patch.day !== undefined) {
    state.detailDay = patch.day;
    state.detailEndDay = patch.endDay !== undefined ? patch.endDay : patch.day;
  } else if (patch.endDay !== undefined) {
    state.detailEndDay = patch.endDay;
  }
  if (patch.category !== undefined) {
    if (patch.category !== state.detailCategory) state.detailSearch = '';
    state.detailCategory = patch.category;
    state.detailSubcategory = '';
    state.detailCategoryGroup = [];
  }
  if (patch.subcategory !== undefined) state.detailSubcategory = patch.subcategory;
  if (state.detailRange !== 'day') {
    state.detailDay = 0;
    state.detailEndDay = 0;
  } else {
    if (!state.detailEndDay) state.detailEndDay = state.detailDay;
    if (state.detailEndDay < state.detailDay) {
      [state.detailDay, state.detailEndDay] = [state.detailEndDay, state.detailDay];
    }
  }
  storeActiveDetailFilter();
  syncDetailFilterLabel();
  syncFilterSheet();
  renderDetail();
}

function setSearchFilter(patch) {
  if (patch.range !== undefined) state.searchRange = patch.range;
  if (patch.day !== undefined) {
    state.searchDay = patch.day;
    state.searchEndDay = patch.endDay !== undefined ? patch.endDay : patch.day;
  } else if (patch.endDay !== undefined) {
    state.searchEndDay = patch.endDay;
  }
  if (patch.category !== undefined) state.searchCategory = patch.category;
  if (state.searchRange !== 'day') {
    state.searchDay = 0;
    state.searchEndDay = 0;
  } else {
    if (!state.searchEndDay) state.searchEndDay = state.searchDay;
    if (state.searchEndDay < state.searchDay) {
      [state.searchDay, state.searchEndDay] = [state.searchEndDay, state.searchDay];
    }
  }
  syncDetailFilterLabel();
  syncFilterSheet();
  renderDetail();
}

function applyVisibleFilter(patch) {
  if (state.searchMode) setSearchFilter(patch);
  else setDetailFilter(patch);
}

function closeFilterSheet() {
  $('#range-sheet').classList.add('hidden');
}

$('#detail-filter-btn').addEventListener('click', () => {
  syncFilterSheet();
  $('#range-sheet').classList.remove('hidden');
});

let noteSearchRenderTimer = 0;
function resetDetailSearch() {
  state.detailSearch = '';
  const input = $('#detail-search-input');
  const clear = $('#detail-search-clear');
  if (input) input.value = '';
  if (clear) clear.classList.add('hidden');
  renderDetail();
}

$('#detail-search-input').addEventListener('input', (e) => {
  state.detailSearch = e.target.value;
  $('#detail-search-clear').classList.toggle('hidden', !state.detailSearch);
  clearTimeout(noteSearchRenderTimer);
  noteSearchRenderTimer = setTimeout(renderDetail, 80);
});

$('#detail-search-clear').addEventListener('click', resetDetailSearch);
$('#page-detail').addEventListener('click', (e) => {
  if (!e.target.closest('[data-clear-detail-search]')) return;
  resetDetailSearch();
});

$('#range-sheet').addEventListener('click', (e) => {
  if (e.target === $('#range-sheet')) closeFilterSheet(); // 点空白处关掉
});

$('#filter-time-chips').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-chip');
  if (!btn) return;
  const r = btn.dataset.range;
  if (r === 'today') { applyVisibleFilter({ range: 'day', day: dayKey(Date.now()) }); return; }
  if (r === 'yesterday') { applyVisibleFilter({ range: 'day', day: dayKey(Date.now()) - LOCAL_DAY_MS }); return; }
  if (r === 'pick') { openDateSheet(); return; }
  applyVisibleFilter({ range: r });
});

$('#filter-cat-chips').addEventListener('click', (e) => {
  const btn = e.target.closest('.filter-chip');
  if (!btn) return;
  applyVisibleFilter({ category: btn.dataset.cat || '' });
});

$('#filter-close').addEventListener('click', closeFilterSheet);
$('#filter-reset').addEventListener('click', () => {
  applyVisibleFilter({ range: 'all', category: '' });
});

/* —— 选择日期区间：快捷范围 + 按年 / 按月 / 按日 ——
 * 统计和明细共用；记录 / 编辑日期仍只取单日。
 * 对外仍写起止日时间戳，不改已有数据结构和筛选状态。 */
const calState = {
  year: 0,
  month: 0,
  gridYear: 0,
  start: 0,
  end: 0,
  mode: 'day',       // 'year' | 'month' | 'day'
  jumpOpen: false,
};
let dateSheetFromFilter = false;
let dateSheetMode = 'detail'; // 'detail' | 'stats' | 'record' | 'edit'
let calDraftTouched = false;

function isRangeDateSheet() {
  return dateSheetMode === 'detail' || dateSheetMode === 'stats';
}

function monthRangeTimestamps(year, month) {
  return {
    start: new Date(year, month, 1).getTime(),
    end: new Date(year, month + 1, 0).getTime(),
  };
}

function yearRangeTimestamps(year) {
  return {
    start: new Date(year, 0, 1).getTime(),
    end: new Date(year, 11, 31).getTime(),
  };
}

function inferCalendarMode(start, end) {
  if (!start || !end) return 'day';
  const a = new Date(start);
  const b = new Date(end);
  if (a.getMonth() === 0 && a.getDate() === 1 && b.getMonth() === 11 && b.getDate() === 31) {
    return 'year';
  }
  const monthEnd = monthRangeTimestamps(b.getFullYear(), b.getMonth()).end;
  if (a.getDate() === 1 && dayKey(end) === dayKey(monthEnd)) return 'month';
  return 'day';
}

function quickDateBounds(key, nowTs = Date.now()) {
  const now = new Date(nowTs);
  const y = now.getFullYear();
  const m = now.getMonth();
  const today = dayKey(nowTs);
  if (key === 'thisMonth') return monthRangeTimestamps(y, m);
  if (key === 'lastMonth') return monthRangeTimestamps(y, m - 1);
  if (key === 'thisYear') return yearRangeTimestamps(y);
  if (key === 'lastYear') return yearRangeTimestamps(y - 1);
  if (key === 'last3m') return { start: new Date(y, m - 2, 1).getTime(), end: today };
  if (key === 'last6m') return { start: new Date(y, m - 5, 1).getTime(), end: today };
  if (key === 'last12m') return { start: new Date(y, m - 11, 1).getTime(), end: today };
  return null;
}

function resetRangeCalendarState(start, end) {
  const a = start ? dayKey(start) : 0;
  const b = end ? dayKey(end) : a;
  calState.start = a && b ? Math.min(a, b) : a;
  calState.end = a && b ? Math.max(a, b) : 0;
  calState.mode = inferCalendarMode(calState.start, calState.end);
  const base = calState.start ? new Date(calState.start) : new Date();
  calState.year = base.getFullYear();
  calState.month = base.getMonth();
  calState.gridYear = calState.year;
  calState.jumpOpen = false;
  calDraftTouched = false;
}

function openRangeDateSheet(mode, range, day, endDay) {
  dateSheetMode = mode;
  let start = 0;
  let end = 0;
  if (range === 'day' && day) {
    start = dayKey(day);
    end = dayKey(endDay || day);
  } else if (range && range !== 'all') {
    const win = Core.rangeWindow(range, Date.now());
    if (win.from != null) {
      start = dayKey(win.from);
      end = dayKey(win.to);
    }
  }
  resetRangeCalendarState(start, end);
  renderCalendar();
  $('#date-sheet').classList.remove('hidden');
}

function openDateSheet() {
  // 日历是从筛选面板里打开的：先把下面那层收起来，避免两个弹层叠在一起看不清
  dateSheetFromFilter = !$('#range-sheet').classList.contains('hidden');
  if (dateSheetFromFilter) $('#range-sheet').classList.add('hidden');
  const range = state.searchMode ? state.searchRange : state.detailRange;
  const day = state.searchMode ? state.searchDay : state.detailDay;
  const endDay = state.searchMode ? state.searchEndDay : state.detailEndDay;
  openRangeDateSheet('detail', range, day, endDay);
}

function openStatsDateSheet() {
  dateSheetFromFilter = false;
  openRangeDateSheet('stats', state.statsRange, state.statsDay, state.statsEndDay);
}

function openRecordDateSheet() {
  dismissKeyboard();
  dateSheetMode = 'record';
  dateSheetFromFilter = false;
  const selected = state.recordDate || dayKey(Date.now());
  resetRangeCalendarState(selected, selected);
  calState.mode = 'day';
  renderCalendar();
  $('#date-sheet').classList.remove('hidden');
}

function openEditDateSheet() {
  dismissKeyboard();
  dateSheetMode = 'edit';
  dateSheetFromFilter = false;
  const selected = state.editDate || dayKey(Date.now());
  resetRangeCalendarState(selected, selected);
  calState.mode = 'day';
  renderCalendar();
  $('#date-sheet').classList.remove('hidden');
}

function closeDateSheet() {
  $('#date-sheet').classList.add('hidden');
  calState.jumpOpen = false;
  if (dateSheetFromFilter) $('#range-sheet').classList.remove('hidden');
  dateSheetFromFilter = false;
}

function applyCalendarRange(start, end) {
  const a = dayKey(start);
  const b = dayKey(end || start);
  const from = Math.min(a, b);
  const to = Math.max(a, b);
  if (dateSheetMode === 'edit') {
    state.editDate = from;
    closeDateSheet();
    syncEditDateRows();
    return;
  }
  if (dateSheetMode === 'record') {
    state.recordDate = from;
    closeDateSheet();
    syncRecordDateRow();
    if (state.cardKind === 'expense') {
      const cat = topCatsOfKind('expense').find((c) => c.name === state.selectedCat);
      if (cat) prepareBudgetPreview(cat, 'expense').catch(() => {});
    }
    return;
  }
  if (dateSheetMode === 'stats') {
    state.statsRange = 'day';
    state.statsDay = from;
    state.statsEndDay = to;
    closeDateSheet();
    syncSortButtons();
    renderStats();
    return;
  }
  applyVisibleFilter({ range: 'day', day: from, endDay: to });
  closeDateSheet();
}

function applyQuickDateRange(key) {
  if (dateSheetMode === 'stats' && (key === 'thisMonth' || key === 'lastMonth')) {
    closeDateSheet();
    applyStatsRange(key, { animate: false });
    return;
  }
  if (dateSheetMode === 'detail' && (key === 'thisMonth' || key === 'lastMonth')) {
    applyVisibleFilter({ range: key });
    closeDateSheet();
    return;
  }
  const bounds = quickDateBounds(key);
  if (!bounds) return;
  calState.start = dayKey(bounds.start);
  calState.end = dayKey(bounds.end);
  applyCalendarRange(calState.start, calState.end);
}

function pickCalendarDay(ts) {
  if (dateSheetMode === 'record' || dateSheetMode === 'edit') {
    calState.start = ts;
    calState.end = ts;
    calDraftTouched = true;
    renderCalendar();
    return;
  }
  if (!calDraftTouched || (calState.start && calState.end)) {
    calState.start = ts;
    calState.end = 0;
  } else {
    const from = Math.min(calState.start, ts);
    const to = Math.max(calState.start, ts);
    calState.start = from;
    calState.end = to;
  }
  calDraftTouched = true;
  renderCalendar();
}

function calendarBoundLabel(ts, mode) {
  if (!ts) return '请选择';
  const d = new Date(ts);
  if (mode === 'year') return `${d.getFullYear()}年`;
  if (mode === 'month') return `${d.getFullYear()}年${d.getMonth() + 1}月`;
  return fmtDayShort(ts);
}

function syncQuickDateChips() {
  document.querySelectorAll('#date-quick-ranges .date-quick-chip').forEach((btn) => {
    const bounds = quickDateBounds(btn.dataset.quick);
    const active = !!(bounds && calState.start && calState.end
      && dayKey(calState.start) === dayKey(bounds.start)
      && dayKey(calState.end) === dayKey(bounds.end));
    btn.classList.toggle('active', active);
  });
}

function syncCalendarSelection() {
  const title = $('#date-sheet-title');
  const ok = $('#cal-confirm');
  if (!title || !ok) return;
  if (!isRangeDateSheet()) {
    const prefix = dateSheetMode === 'edit' ? '修改日期' : '记录日期';
    title.textContent = calState.start ? `${prefix} · ${fmtDayShort(calState.start)}` : `选择${prefix}`;
    ok.disabled = !calState.start;
    ok.textContent = '确定';
    return;
  }

  const unit = calState.mode === 'year' ? '年份' : (calState.mode === 'month' ? '月份' : '日期');

  if (!calState.start) {
    title.textContent = `选择开始${unit}`;
    ok.disabled = true;
    ok.textContent = '确定';
    return;
  }
  if (!calState.end) {
    title.textContent = `${calendarBoundLabel(calState.start, calState.mode)} → 请选择结束${unit}`;
    ok.disabled = true;
    ok.textContent = '确定';
    return;
  }
  if (calState.mode === 'year' || calState.mode === 'month') {
    const a = calendarBoundLabel(calState.start, calState.mode);
    const b = calendarBoundLabel(calState.end, calState.mode);
    title.textContent = a === b ? a : `${a}—${b}`;
  } else {
    title.textContent = fmtRangeShort(calState.start, calState.end);
  }
  ok.disabled = false;
  ok.textContent = '确定';
}

function renderCalJump() {
  const box = $('#cal-jump');
  if (!box) return;
  box.classList.toggle('hidden', !calState.jumpOpen);
  if (!calState.jumpOpen) return;
  $('#cal-jump-year').textContent = `${calState.year}年`;
  const now = new Date();
  const months = $('#cal-jump-months');
  months.innerHTML = '';
  for (let m = 0; m < 12; m++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cal-jump-month' + (m === calState.month ? ' active' : '');
    btn.dataset.month = String(m);
    btn.textContent = `${m + 1}月`;
    btn.disabled = calState.year > now.getFullYear()
      || (calState.year === now.getFullYear() && m > now.getMonth());
    months.appendChild(btn);
  }
}

function renderDayCalendar() {
  const y = calState.year;
  const m = calState.month;
  $('#cal-title').textContent = `${y}年${m + 1}月`;
  const grid = $('#cal-grid');
  grid.innerHTML = '';
  const first = new Date(y, m, 1);
  const offset = (first.getDay() + 6) % 7; // 周一 = 第一列
  const total = new Date(y, m + 1, 0).getDate();
  const nowKey = dayKey(Date.now());
  for (let i = 0; i < offset; i++) {
    const pad = document.createElement('span');
    pad.className = 'cal-blank';
    grid.appendChild(pad);
  }
  for (let d = 1; d <= total; d++) {
    const ts = new Date(y, m, d).getTime();
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cal-day';
    b.dataset.day = String(ts);
    b.textContent = String(d);
    if (ts === nowKey) b.classList.add('today');
    const rangeEnd = calState.end || calState.start;
    if (calState.start && ts >= calState.start && ts <= rangeEnd) b.classList.add('in-range');
    if (ts === calState.start || (calState.end && ts === calState.end)) b.classList.add('sel');
    if (ts > nowKey) b.disabled = true;
    grid.appendChild(b);
  }
  renderCalJump();
}

function pickRangeYear(year) {
  const chosen = yearRangeTimestamps(year);
  if (!calState.start || calState.end) {
    calState.start = chosen.start;
    calState.end = 0;
  } else if (calState.start && chosen.end < calState.start) {
    const oldStartYear = new Date(calState.start).getFullYear();
    calState.start = chosen.start;
    calState.end = yearRangeTimestamps(oldStartYear).end;
  } else {
    calState.end = chosen.end;
  }
  calState.year = year;
  calState.month = 0;
  calState.gridYear = year;
  calDraftTouched = true;
  renderCalendar();
}

function pickRangeMonth(year, month) {
  const chosen = monthRangeTimestamps(year, month);
  if (!calState.start || calState.end) {
    calState.start = chosen.start;
    calState.end = 0;
  } else if (calState.start && chosen.end < calState.start) {
    const oldStart = new Date(calState.start);
    calState.start = chosen.start;
    calState.end = monthRangeTimestamps(oldStart.getFullYear(), oldStart.getMonth()).end;
  } else {
    calState.end = chosen.end;
  }
  calState.year = year;
  calState.month = month;
  calState.gridYear = year;
  calDraftTouched = true;
  renderCalendar();
}

function renderDateGrid() {
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth();
  const box = $('#cal-grid-options');
  box.innerHTML = '';

  if (calState.mode === 'year') {
    const decade = Math.floor(calState.gridYear / 10) * 10;
    $('#cal-grid-heading').textContent = `${decade}–${decade + 9}年`;
    box.className = 'date-grid-options years';
    const startYear = calState.start ? new Date(calState.start).getFullYear() : null;
    const endYear = calState.end ? new Date(calState.end).getFullYear() : null;
    for (let y = decade; y < decade + 10; y++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'date-grid-option';
      btn.dataset.year = String(y);
      btn.textContent = `${y}年`;
      btn.disabled = y > currentYear;
      if (startYear != null && endYear != null && y >= startYear && y <= endYear) btn.classList.add('in-range');
      if (y === startYear || y === endYear) btn.classList.add('sel');
      box.appendChild(btn);
    }
    return;
  }

  const y = calState.gridYear;
  $('#cal-grid-heading').textContent = `${y}年`;
  box.className = 'date-grid-options';
  const startDate = calState.start ? new Date(calState.start) : null;
  const endDate = calState.end ? new Date(calState.end) : null;
  const startKey = startDate ? startDate.getFullYear() * 12 + startDate.getMonth() : null;
  const endKey = endDate ? endDate.getFullYear() * 12 + endDate.getMonth() : null;
  for (let m = 0; m < 12; m++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'date-grid-option';
    btn.dataset.year = String(y);
    btn.dataset.month = String(m);
    btn.textContent = `${m + 1}月`;
    btn.disabled = y > currentYear || (y === currentYear && m > currentMonth);
    const key = y * 12 + m;
    if (startKey != null && endKey != null && key >= startKey && key <= endKey) btn.classList.add('in-range');
    if (key === startKey || key === endKey) btn.classList.add('sel');
    box.appendChild(btn);
  }
}

function renderCalendar() {
  const rangeMode = isRangeDateSheet();
  const dateBox = document.querySelector('#date-sheet .date-box');
  if (dateBox) dateBox.classList.toggle('range-mode', rangeMode);
  $('#date-range-tools').classList.toggle('hidden', !rangeMode);
  $('#cal-today').classList.toggle('hidden', rangeMode);
  if (rangeMode) {
    document.querySelectorAll('.date-mode-btn').forEach((btn) => {
      const active = btn.dataset.dateMode === calState.mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    syncQuickDateChips();
  }
  const gridMode = rangeMode && (calState.mode === 'year' || calState.mode === 'month');
  $('#cal-month-panel').classList.toggle('hidden', !gridMode);
  $('#cal-day-panel').classList.toggle('hidden', gridMode);
  if (gridMode) renderDateGrid();
  else renderDayCalendar();
  syncCalendarSelection();
}

$('#date-quick-ranges').addEventListener('click', (e) => {
  const btn = e.target.closest('.date-quick-chip');
  if (!btn) return;
  applyQuickDateRange(btn.dataset.quick);
});

$('#date-granularity').addEventListener('click', (e) => {
  const btn = e.target.closest('.date-mode-btn');
  if (!btn) return;
  calState.mode = btn.dataset.dateMode;
  calState.jumpOpen = false;
  const base = calState.start || calState.end;
  if (base) calState.gridYear = new Date(base).getFullYear();
  renderCalendar();
});

$('#cal-grid-options').addEventListener('click', (e) => {
  const btn = e.target.closest('.date-grid-option');
  if (!btn || btn.disabled) return;
  const year = Number(btn.dataset.year);
  if (calState.mode === 'year') {
    pickRangeYear(year);
    return;
  }
  if (calState.mode === 'month') pickRangeMonth(year, Number(btn.dataset.month));
});

$('#cal-grid-prev').addEventListener('click', () => {
  const step = calState.mode === 'year' ? 10 : 1;
  calState.gridYear = Math.max(new Date().getFullYear() - 100, calState.gridYear - step);
  renderCalendar();
});

$('#cal-grid-next').addEventListener('click', () => {
  const step = calState.mode === 'year' ? 10 : 1;
  calState.gridYear = Math.min(new Date().getFullYear(), calState.gridYear + step);
  renderCalendar();
});

$('#cal-grid').addEventListener('click', (e) => {
  const b = e.target.closest('.cal-day');
  if (!b || b.disabled) return;
  pickCalendarDay(Number(b.dataset.day));
});

$('#cal-title').addEventListener('click', () => {
  calState.jumpOpen = !calState.jumpOpen;
  renderCalendar();
});

$('#cal-jump-prev').addEventListener('click', () => {
  calState.year = Math.max(new Date().getFullYear() - 100, calState.year - 1);
  renderCalendar();
});

$('#cal-jump-next').addEventListener('click', () => {
  calState.year = Math.min(new Date().getFullYear(), calState.year + 1);
  renderCalendar();
});

$('#cal-jump-months').addEventListener('click', (e) => {
  const btn = e.target.closest('.cal-jump-month');
  if (!btn || btn.disabled) return;
  calState.month = Number(btn.dataset.month);
  calState.jumpOpen = false;
  renderCalendar();
});

$('#cal-prev').addEventListener('click', () => {
  calState.month -= 1;
  if (calState.month < 0) { calState.month = 11; calState.year -= 1; }
  calState.jumpOpen = false;
  renderCalendar();
});

$('#cal-next').addEventListener('click', () => {
  calState.month += 1;
  if (calState.month > 11) { calState.month = 0; calState.year += 1; }
  calState.jumpOpen = false;
  renderCalendar();
});

$('#cal-cancel').addEventListener('click', closeDateSheet);
$('#cal-confirm').addEventListener('click', () => {
  if (!calState.start) return;
  applyCalendarRange(calState.start, calState.end || calState.start);
});
$('#cal-today').addEventListener('click', () => {
  const today = dayKey(Date.now());
  calState.start = today;
  calState.end = today;
  calDraftTouched = true;
  applyCalendarRange(today, today);
});
$('#date-sheet').addEventListener('click', (e) => {
  if (e.target === $('#date-sheet')) closeDateSheet();
});

/* ---------- 8.8 提醒时间面板（三列滚轮） ----------
 * 不用系统的 datetime-local：iOS 上它文字居中、高度和别的输入框不一样，
 * 弹出的日历 + 还原/✓ 也跟应用不是一套视觉。
 * 这里用的是移动端最常见的"滚轮"：日期 / 时 / 分 三列，上下滑动，中间高亮格就是选中的。
 * （GitHub 上 rolldate / iosSelect 这类库的核心就是 CSS scroll-snap，这里不引依赖，自己写。） */
const REMIND_DAY_COUNT = 14;
const WHEEL_ITEM_H = 40;
const REMIND_MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
let remindDraft = { dayOffset: 1, hour: 9, minute: 0 };

function remindDayLabel(offset) {
  if (offset === 0) return '今天';
  if (offset === 1) return '明天';
  if (offset === 2) return '后天';
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getMonth() + 1}/${d.getDate()} 周${'日一二三四五六'[d.getDay()]}`;
}

function remindTsOf(draft) {
  const d = new Date();
  d.setDate(d.getDate() + draft.dayOffset);
  d.setHours(draft.hour, draft.minute, 0, 0);
  return d.getTime();
}

// 打开面板时，把当前值（没设过就用"下一个整点"）拆成 天/时/分
function remindDraftFromValue() {
  const ts = fromLocalInput($('#note-remind').value);
  const d = ts ? new Date(ts) : new Date(Date.now() + 3600000);
  // 秒一律抹掉；分钟按 5 分钟取整（滚轮只有 5 分钟一档）。
  // setMinutes(60) 会自动进位到下一个小时，不用自己算。
  d.setSeconds(0, 0);
  d.setMinutes(Math.round(d.getMinutes() / 5) * 5);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const offset = Math.round((dayKey(d.getTime()) - start.getTime()) / 86400000);
  const minute = REMIND_MINUTES.indexOf(d.getMinutes());
  return {
    dayOffset: Math.max(0, Math.min(REMIND_DAY_COUNT - 1, offset)),
    hour: d.getHours(),
    minute: minute >= 0 ? d.getMinutes() : 0,
  };
}

function clampIndex(i, max) {
  const n = isNaN(i) ? 0 : i;
  return Math.max(0, Math.min(max, n));
}

function markWheelActive(col, index) {
  Array.prototype.forEach.call(col.children, (c, i) => {
    c.classList.toggle('active', i === index);
  });
}

// 铺一列滚轮，并滚到指定位置（scrollTop = 序号 × 行高，配合 padding 正好居中）
function renderWheelCol(col, labels, index) {
  col.innerHTML = '';
  labels.forEach((label) => {
    const item = document.createElement('div');
    item.className = 'wheel-item';
    item.textContent = label;
    col.appendChild(item);
  });
  col.scrollTop = index * WHEEL_ITEM_H;
  markWheelActive(col, index);
}

// 确定按钮上直接写清楚"会设成几点"，省得再回头确认
function syncRemindOk() {
  const ok = $('#remind-sheet-ok');
  if (ok) ok.textContent = `确定 · ${Core.fmtRemind(remindTsOf(remindDraft))}`;
}

function renderRemindSheet() {
  renderWheelCol($('#remind-days'),
    Array.from({ length: REMIND_DAY_COUNT }, (_, i) => remindDayLabel(i)),
    remindDraft.dayOffset);
  renderWheelCol($('#remind-hours'),
    Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0')),
    remindDraft.hour);
  renderWheelCol($('#remind-minutes'),
    REMIND_MINUTES.map((m) => String(m).padStart(2, '0')),
    Math.max(0, REMIND_MINUTES.indexOf(remindDraft.minute)));
  syncRemindOk();
}

// 手指停下后把三列当前停在中间的那一格读回来
function readRemindWheels() {
  const days = $('#remind-days');
  const hours = $('#remind-hours');
  const minutes = $('#remind-minutes');
  if (!days || !hours || !minutes) return;
  const di = clampIndex(Math.round((days.scrollTop || 0) / WHEEL_ITEM_H), REMIND_DAY_COUNT - 1);
  const hi = clampIndex(Math.round((hours.scrollTop || 0) / WHEEL_ITEM_H), 23);
  const mi = clampIndex(Math.round((minutes.scrollTop || 0) / WHEEL_ITEM_H), REMIND_MINUTES.length - 1);
  remindDraft = { dayOffset: di, hour: hi, minute: REMIND_MINUTES[mi] };
  markWheelActive(days, di);
  markWheelActive(hours, hi);
  markWheelActive(minutes, mi);
  syncRemindOk();
}

['#remind-days', '#remind-hours', '#remind-minutes'].forEach((sel) => {
  const el = $(sel);
  if (el && typeof el.addEventListener === 'function') el.addEventListener('scroll', readRemindWheels, { passive: true });
});

function openRemindSheet() {
  dismissKeyboard(); // 键盘和面板别同时占着屏幕
  remindDraft = remindDraftFromValue();
  // 必须**先**把面板显示出来再铺滚轮：
  // 元素还在 display:none 时设 scrollTop 是无效的（没有布局，值会被丢掉），
  // 结果就是滚轮停在 0 号位、和确定按钮上写的对不上（真机上就这么错了一版）。
  $('#remind-sheet').classList.remove('hidden');
  renderRemindSheet();
}

function closeRemindSheet() {
  $('#remind-sheet').classList.add('hidden');
}

// 面板上的快捷按钮：点完直接设好并关掉（最常用的是这几个）
$('#remind-sheet-quick').addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const d = new Date();
  if (btn.dataset.min) {
    d.setTime(Date.now() + Number(btn.dataset.min) * 60000);
  } else if (btn.dataset.today) {
    d.setHours(Number(btn.dataset.today), 0, 0, 0);
  } else if (btn.dataset.tomorrow) {
    d.setDate(d.getDate() + 1);
    d.setHours(Number(btn.dataset.tomorrow), 0, 0, 0);
  }
  setRemindValue(d.getTime());
  closeRemindSheet();
});

$('#remind-sheet-ok').addEventListener('click', () => {
  setRemindValue(remindTsOf(remindDraft));
  closeRemindSheet();
});
$('#remind-sheet-clear').addEventListener('click', () => {
  setRemindValue(0);
  closeRemindSheet();
});
$('#remind-sheet-cancel').addEventListener('click', closeRemindSheet);
$('#remind-sheet').addEventListener('click', (e) => {
  if (e.target === $('#remind-sheet')) closeRemindSheet(); // 点空白处关掉
});

// 点分组标题折叠 / 展开（状态会记在本机，刷新后还在）
$('#page-detail').addEventListener('click', (e) => {
  const head = e.target.closest('.cat-group-head');
  if (!head) return;
  const block = head.closest('.cat-group-block');
  if (!block) return;
  block.classList.toggle('collapsed', toggleGroupCollapsed(block.dataset.groupKey));
});
$('#page-detail').addEventListener('click', (e) => {
  if (e.target.closest('.detail-pane .go-record')) switchTab('page-record');
});

/* ---------- 9. Tab 切换 ---------- */
const PAGE_RENDERERS = {
  'page-detail': () => renderDetail(),
  'page-stats': () => renderStats(),
  'page-mine': () => renderMine(),
};

function switchTab(pageId) {
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.toggle('active', b.dataset.page === pageId));
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === pageId));
  if (pageId === 'page-record') {
    requestAnimationFrame(() => syncRecordCarouselLayout(false));
  }
  const render = PAGE_RENDERERS[pageId];
  // 渲染出错也要说出来，不能让页面静静地空着（空着最容易被当成"数据没了"）
  if (render) {
    Promise.resolve()
      .then(render)
      .catch((err) => {
        console.error('渲染 ' + pageId + ' 失败', err);
        showFatal('渲染 ' + pageId + ' 失败 —— 请把这段发给我：\n' + errDetail(err));
      });
  }

}

document.querySelectorAll('.tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.page));
});

// 冷启动（浏览器重新加载文档）时固定回到「记录 → 支出」。
// 普通热启动和 bfcache 恢复不调用这个函数，保留用户离开时的页面和子分类。
function returnToRecordExpense() {
  if (state.cardKind) closeCard();
  state.recordGroup = 'expense';
  syncRecordGroup();
  syncRecordCarouselLayout(false);
  switchTab('page-record');
  try { window.scrollTo(0, 0); } catch (err) { /* 忽略 */ }
}

/* ---------- 9.1 统计页 ---------- */
const STATS_PANE_RANGES = [...STATS_RANGE_ORDER, 'day'];

function ensureStatsPanes() {
  const track = $('#stats-carousel-track');
  if (!track || track.children.length === STATS_PANE_RANGES.length) return;
  track.innerHTML = '';
  STATS_PANE_RANGES.forEach((range) => {
    const pane = document.createElement('section');
    pane.className = 'stats-pane';
    pane.dataset.range = range;
    pane.innerHTML = `
      <div class="stat-card">
        <div class="stat-summary">
          <div class="stat-item">
            <div class="stat-item-label stat-label"></div>
            <div class="stat-item-value stat-expense">¥0</div>
          </div>
          <div class="stat-item">
            <div class="stat-item-label stat-label-income"></div>
            <div class="stat-item-value income stat-income">¥0</div>
          </div>
          <div class="stat-item">
            <div class="stat-item-label">结余</div>
            <div class="stat-item-value balance stat-balance">¥0</div>
          </div>
        </div>
        <div class="stat-budget-inline hidden"></div>
      </div>
      <div class="stat-section stat-cats-section">
        <div class="stat-section-head">
          <div class="stat-section-title"><span class="stat-cats-title">花在哪</span><span class="stat-section-sub stat-cats-total"></span></div>
          <div class="type-switch stat-switch stat-cat-switch">
            <button class="type-btn active" data-stat-type="expense">支出</button>
            <button class="type-btn" data-stat-type="income">收入</button>
          </div>
        </div>
        <div class="stat-cats"></div>
        <div class="stat-cats-empty empty-state hidden">
          <div class="stat-empty-scene">
            <div class="stat-mini-bars"><i></i><i></i><i></i><i></i></div>
            <img class="stat-empty-cat" src="./icons/xiaoke-ip-sleep.png" alt=""
              loading="lazy" decoding="async">
          </div>
          <div class="empty-text">这个范围里还没有支出</div>
        </div>
      </div>
      <div class="stat-section stat-days-section">
        <div class="stat-section-title">每天花了多少</div>
        <div class="stat-days-picker" aria-live="polite"></div>
        <div class="stat-days-chart">
          <div class="stat-days-y-axis" aria-hidden="true"></div>
          <div class="stat-days-plot">
            <div class="stat-days-grid" aria-hidden="true"></div>
            <div class="stat-days"></div>
            <div class="stat-days-average" aria-hidden="true"><span></span></div>
          </div>
          <div class="stat-days-x-axis" aria-hidden="true"></div>
        </div>
        <div class="stat-days-footer"></div>
      </div>`;
    track.appendChild(pane);
  });
}

function statsPaneFor(range) {
  return document.querySelector(`.stats-pane[data-range="${range}"]`);
}

function statsCarouselElements() {
  const viewport = $('#stats-carousel-viewport');
  const track = $('#stats-carousel-track');
  if (!viewport || !track) return null;
  const panes = STATS_PANE_RANGES.map(statsPaneFor);
  if (panes.some((el) => !el)) return null;
  return { viewport, track, panes };
}

function syncStatsCarouselLayout(animate = false) {
  const carousel = statsCarouselElements();
  if (!carousel) return;
  const idx = Math.max(0, STATS_PANE_RANGES.indexOf(state.statsRange));
  const width = carousel.viewport.clientWidth;
  if (!width) return;
  const step = width + 12;
  carousel.track.style.transition = animate
    ? 'transform 0.28s cubic-bezier(0.2, 0.82, 0.2, 1)'
    : 'none';
  carousel.track.style.transform = `translate3d(${-idx * step}px, 0, 0)`;
  carousel.viewport.style.transition = animate ? 'height 0.18s ease' : 'none';
  carousel.viewport.style.height = `${carousel.panes[idx].getBoundingClientRect().height}px`;
  setSwitchIndicator(document.querySelector('.stats-range-bar .sort-switch'), idx, animate);
}

function prepareStatsCarouselDrag(dx) {
  const carousel = statsCarouselElements();
  if (!carousel) return null;
  const idx = Math.max(0, STATS_PANE_RANGES.indexOf(state.statsRange));
  const neighborIdx = dx < 0 ? idx + 1 : idx - 1;
  const currentH = carousel.panes[idx].getBoundingClientRect().height;
  const neighborH = neighborIdx >= 0 && neighborIdx < carousel.panes.length
    ? carousel.panes[neighborIdx].getBoundingClientRect().height
    : 0;
  const step = carousel.viewport.clientWidth + 12;
  carousel.track.style.transition = 'none';
  carousel.viewport.style.transition = 'height 0.1s ease';
  carousel.viewport.style.height = `${Math.max(currentH, neighborH)}px`;
  return { ...carousel, idx, step };
}

function moveStatsCarousel(dx, dragState) {
  if (!dragState) return;
  const { idx, step, track } = dragState;
  let move = dx;
  if ((idx === 0 && dx > 0) || (idx >= STATS_RANGE_ORDER.length - 1 && dx < 0)) {
    move = dx * 0.28;
  }
  track.style.transform = `translate3d(${-idx * step + move}px, 0, 0)`;
  setSwitchIndicator(document.querySelector('.stats-range-bar .sort-switch'), idx - move / step, false);
}

function renderStatsPane(range, records, budget) {
  const pane = statsPaneFor(range);
  if (!pane) return;
  const customRange = range === 'day'
    ? { from: state.statsDay, to: state.statsEndDay || state.statsDay }
    : undefined;
  const singleDay = range === 'today'
    || (range === 'day' && dayKey(state.statsDay) === dayKey(state.statsEndDay || state.statsDay));
  const s = Core.summarize(records, range, customRange);
  const customText = range === 'day'
    ? fmtRangeCompact(state.statsDay, state.statsEndDay || state.statsDay)
    : '';
  const rangeText = range === 'day'
    ? (singleDay ? fmtDayShort(state.statsDay) : (customText.length <= 4 ? customText : '区间'))
    : (Core.RANGE_LABELS[range] || '');
  pane.querySelector('.stat-label').textContent = `${rangeText}支出`;
  pane.querySelector('.stat-label-income').textContent = `${rangeText}收入`;
  pane.querySelector('.stat-expense').textContent = formatStatAmount(s.expenseTotal);
  pane.querySelector('.stat-income').textContent = formatStatAmount(s.incomeTotal);
  pane.querySelector('.stat-balance').textContent = formatStatAmount(s.balance);
  renderStatBudget(pane, range, records, budget);

  const isIncome = state.statsCatType === 'income';
  const total = isIncome ? s.incomeTotal : s.expenseTotal;
  pane.querySelector('.stat-cats-title').textContent = isIncome ? '从哪来' : '花在哪';
  pane.querySelector('.stat-cats-total').textContent = total > 0 ? `共 ${formatStatAmount(total)}` : '';
  pane.querySelectorAll('.stat-cat-switch .type-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.statType === state.statsCatType);
  });
  renderStatCats(
    pane,
    isIncome ? s.byCategoryIncome : s.byCategory,
    isIncome ? 'income' : 'expense',
    range
  );
  let chartFrom = null;
  let chartTo = null;
  if (range === 'day') {
    chartFrom = dayKey(state.statsDay);
    chartTo = dayKey(state.statsEndDay || state.statsDay);
  } else {
    const win = Core.rangeWindow(range, Date.now());
    chartFrom = win.from == null ? null : dayKey(win.from);
    chartTo = dayKey(win.to == null ? Date.now() : win.to);
  }
  const spanDays = chartFrom != null && chartTo != null
    ? Math.max(1, Math.round((chartTo - chartFrom) / LOCAL_DAY_MS) + 1)
    : s.byDay.length;
  pane.querySelector('.stat-days-section').classList.toggle('hidden', singleDay);
  renderStatDays(pane, s.byDay, {
    from: chartFrom,
    to: chartTo,
    spanDays,
  });
}

async function renderStats() {
  if (state.statsRange === 'day' && !state.statsDay) state.statsRange = 'today';
  if (state.statsRange === 'day' && !state.statsEndDay) state.statsEndDay = state.statsDay;
  const bookId = state.currentBookId;
  const [recordsAll, budget] = await Promise.all([
    dbGetAll('records'),
    getMonthlyBudget(bookId),
  ]);
  updateBookBalances(recordsAll);
  const records = bookEntries(recordsAll, bookId);
  ensureStatsPanes();
  syncBookSelectors();
  STATS_RANGE_ORDER.forEach((range) => renderStatsPane(range, records, budget));
  if (state.statsRange === 'day') renderStatsPane('day', records, budget);
  const activePane = statsPaneFor(state.statsRange);
  const activeHasCats = activePane && !activePane.querySelector('.stat-cats').classList.contains('hidden');
  const pageIp = $('#stats-page-ip');
  if (pageIp) pageIp.classList.toggle('hidden', !activeHasCats);
  syncSortButtons();
  syncStatsCarouselLayout(false);
}

function statBudgetMonthTs(range) {
  const now = new Date();
  if (range === 'thisMonth') return now.getTime();
  if (range === 'lastMonth') return new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
  if (range === 'day' && state.statsDay) {
    const start = new Date(state.statsDay);
    const end = new Date(state.statsEndDay || state.statsDay);
    if (start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth()) {
      return start.getTime();
    }
  }
  return null;
}

function budgetBarWidth(metric) {
  return Math.max(0, Math.min(100, metric.ratio * 100)).toFixed(1);
}

function budgetStatusText(metric) {
  return metric.over > 0
    ? `超支 ${formatStatAmount(metric.over)}`
    : `剩余 ${formatStatAmount(metric.remaining)}`;
}

// 月度预算直接嵌在收支汇总卡里：收起只露总进度，点击再展开分类预算，
// 不再单独占一张大卡；今日 / 本周没有月预算语境，整块隐藏。
function renderStatBudgetCategories(progress) {
  const rows = progress.categories.map((m) => `
    <div class="budget-cat-progress level-${m.level}">
      <div class="budget-progress-head">
        <span>${escapeHtml(m.icon)} ${escapeHtml(m.name)}</span>
        <b>${m.percent}%</b>
      </div>
      <div class="budget-progress-track"><i style="width:${budgetBarWidth(m)}%"></i></div>
      <div class="budget-progress-meta">
        <span>${formatStatAmount(m.spent)} / ${formatStatAmount(m.budget)}</span>
        <strong>${budgetStatusText(m)}</strong>
      </div>
    </div>`).join('');
  return rows ? `<div class="budget-cat-progress-list">${rows}</div>` : '';
}

function renderStatBudget(pane, range, records, budget) {
  const box = pane.querySelector('.stat-budget-inline');
  if (!box) return;
  const monthTs = statBudgetMonthTs(range);
  if (!monthTs) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const progress = budget
    ? Core.monthlyBudgetProgress(records, CATEGORIES, budget, monthTs)
    : null;
  const hasBudget = !!(progress && (progress.total || progress.categories.length));
  box.classList.remove('hidden');
  const budgetLabel = (win) => {
    if (range === 'today' || range === 'week') return '';
    if (range === 'thisMonth') return '本月支出预算';
    if (range === 'lastMonth') return '上月支出预算';
    return `${win.month}月支出预算（整月）`;
  };
  if (!hasBudget) {
    const win = Core.monthWindow(monthTs);
    box.innerHTML = `
      <button type="button" class="stat-budget-setup" data-open-budget>
        <span class="stat-budget-setup-copy">
          <b>${budgetLabel(win)}</b>
          <small>还没有设置，点这里添加</small>
        </span>
        <span class="stat-budget-setup-action">去设置 ›</span>
      </button>`;
    return;
  }
  const win = progress.window;
  const hasTotal = !!progress.total;
  let metric = progress.total;
  let label = budgetLabel(win);
  if (!hasTotal) {
    const sumSpent = progress.categories.reduce((sum, m) => sum + m.spent, 0);
    const sumBudget = progress.categories.reduce((sum, m) => sum + m.budget, 0);
    metric = Core.budgetMetric(sumSpent, sumBudget);
    label = `分类支出预算（${progress.categories.length}项）`;
  }
  const open = !!state.statsBudgetOpen[range];
  const categoriesHtml = renderStatBudgetCategories(progress);
  const detailsText = categoriesHtml
    || '<div class="stat-budget-no-cats">还没有设置分类预算，可以点右侧编辑补充。</div>';
  box.innerHTML = `
    <div class="stat-budget-strip">
      <button type="button" class="stat-budget-toggle level-${metric.level}${open ? ' open' : ''}"
        data-budget-toggle aria-expanded="${open}" aria-controls="stat-budget-details-${range}">
        <span class="stat-budget-strip-head">
          <span class="stat-budget-strip-label">${label}</span>
          <span class="stat-budget-strip-value"><b>${metric.percent}%</b><span class="budget-chev" aria-hidden="true">${open ? '⌄' : '›'}</span></span>
        </span>
        <span class="budget-progress-track"><i style="width:${budgetBarWidth(metric)}%"></i></span>
        <span class="stat-budget-strip-meta">
          <span>已花 ${formatStatAmount(metric.spent)} / 预算 ${formatStatAmount(metric.budget)}</span>
          <strong>${budgetStatusText(metric)}</strong>
        </span>
      </button>
      <div class="stat-budget-details${open ? '' : ' hidden'}" id="stat-budget-details-${range}">
        <div class="stat-budget-details-head">
          <span>分类预算使用</span>
          <button type="button" class="budget-edit-btn" data-open-budget>编辑预算</button>
        </div>
        ${detailsText}
      </div>
    </div>`;
}

$('#page-stats').addEventListener('click', (e) => {
  const budgetEdit = e.target.closest('[data-open-budget]');
  if (budgetEdit) {
    openBudgetModal().catch((err) => showToast('预算设置打开失败：' + errDetail(err), 'error', { duration: 5000 }));
    return;
  }
  const budgetToggle = e.target.closest('[data-budget-toggle]');
  if (budgetToggle) {
    const pane = budgetToggle.closest('.stats-pane');
    const range = pane && pane.dataset.range;
    if (!range) return;
    const open = !state.statsBudgetOpen[range];
    state.statsBudgetOpen[range] = open;
    budgetToggle.classList.toggle('open', open);
    budgetToggle.setAttribute('aria-expanded', String(open));
    const chev = budgetToggle.querySelector('.budget-chev');
    if (chev) chev.textContent = open ? '⌄' : '›';
    const details = pane.querySelector('.stat-budget-details');
    if (details) details.classList.toggle('hidden', !open);
    syncStatsCarouselLayout(true);
    return;
  }
  const catBtn = e.target.closest('[data-stat-type]');
  if (!catBtn) return;
  state.statsCatType = catBtn.dataset.statType;
  prefs.setValue('stats-cat-type', state.statsCatType);
  renderStats();
});

const STAT_COLORS = ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6'];

function statCatOf(name, isIncome) {
  return topCatsOfKind(isIncome ? 'income' : 'expense').find((x) => x.name === name)
    || { name: name || '未分类', icon: '📦' };
}

function finishDetailJump() {
  requestAnimationFrame(() => window.scrollTo({ top: 0, behavior: 'auto' }));
  requestAnimationFrame(() => requestAnimationFrame(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }));
}

function jumpToExpenseDay(dayTs, endTs = dayTs) {
  storeActiveDetailFilter();
  state.detailType = 'expense';
  state.detailTypeManual = true;
  state.detailRange = 'day';
  state.detailDay = dayKey(dayTs);
  state.detailEndDay = dayKey(endTs);
  state.detailCategory = '';
  state.detailSubcategory = '';
  state.detailCategoryGroup = [];
  state.detailSearch = '';
  state.expandedNoteId = null;
  prefs.setValue('detail-type', 'expense');
  storeActiveDetailFilter();
  syncTypeButtons();
  syncDetailFilterLabel();
  syncFilterSheet();
  switchTab('page-detail');
  finishDetailJump();
}

function statsCatExpansionKey(range, type, category) {
  return `${range}|${type}|${category}`;
}

function statCategoryChildren(category) {
  const configured = subcatsOf(category.name, 'expense')
    .map((cat) => cat.name)
    .filter((name) => name && name !== category.name);
  const amounts = new Map(configured.map((name) => [name, 0]));
  let unassignedAmount = 0;
  (category.subcategories || []).forEach((child) => {
    const amount = Number(child.amount) || 0;
    if (child.isUnassigned) {
      unassignedAmount += amount;
      return;
    }
    const name = String(child.name || '').trim();
    if (name && name !== category.name) amounts.set(name, amount);
  });
  const named = Array.from(amounts.entries())
    .map(([name, amount]) => ({ name, amount, isUnassigned: false }))
    .sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name, 'zh'));
  if (unassignedAmount > 0 && (configured.length > 0 || named.length > 0)) {
    named.push({ name: '未选子分类', amount: unassignedAmount, isUnassigned: true });
  }
  return named;
}

function jumpFromStats(range, category, isIncome, {
  categoryGroup = [],
  subcategory = '',
} = {}) {
  storeActiveDetailFilter();
  state.detailType = isIncome ? 'income' : 'expense';
  state.detailTypeManual = true;
  prefs.setValue('detail-type', state.detailType);
  if (range === 'today') {
    state.detailRange = 'day';
    state.detailDay = dayKey(Date.now());
    state.detailEndDay = state.detailDay;
  } else if (range === 'day') {
    state.detailRange = 'day';
    state.detailDay = state.statsDay;
    state.detailEndDay = state.statsEndDay || state.statsDay;
  } else {
    state.detailRange = range;
    state.detailDay = 0;
    state.detailEndDay = 0;
  }
  state.detailCategory = category;
  state.detailSubcategory = subcategory;
  state.detailCategoryGroup = [...categoryGroup];
  state.detailSearch = '';
  state.expandedNoteId = null;
  storeActiveDetailFilter();
  syncTypeButtons();
  syncDetailFilterLabel();
  syncFilterSheet();
  switchTab('page-detail');
  finishDetailJump();
}

function renderStatCats(pane, list, type, range) {
  const isIncome = type === 'income';
  const box = pane.querySelector('.stat-cats');
  box.innerHTML = '';
  const hasData = list.length > 0;
  box.classList.toggle('hidden', !hasData);
  pane.querySelector('.stat-cats-empty').classList.toggle('hidden', hasData);
  const emptyCat = pane.querySelector('.stat-cats-empty .stat-empty-cat');
  if (emptyCat && !hasData) {
    emptyCat.src = isIncome
      ? './icons/xiaoke-ip-think.png'
      : './icons/xiaoke-ip-sleep.png';
  }
  pane.querySelector('.stat-cats-empty .empty-text').textContent =
    isIncome ? '这个范围里还没有收入' : '这个范围里还没有支出';
  if (!hasData) return;

  // 超过 6 块会看不出区别：前 5 个 + 其他（和已确认的方案一致）
  let items = list.slice();
  if (items.length > 6) {
    const rest = items.slice(5);
    items = items.slice(0, 5).concat([{
      name: '其他',
      amount: rest.reduce((s, c) => s + c.amount, 0),
      ratio: rest.reduce((s, c) => s + c.ratio, 0),
      isOther: true,
      members: rest.map((c) => c.name),
      memberItems: rest,
    }]);
  }

  const total = items.reduce((s, c) => s + (Number(c.amount) || 0), 0);
  // 收入从薄荷绿起、支出从深玫瑰起：同一套图，两种口径一眼能分
  const colors = isIncome
    ? ['--chart-2', '--chart-1', '--chart-3', '--chart-4', '--chart-5', '--chart-6']
    : STAT_COLORS;

  let acc = 0;
  const stops = total > 0
    ? items.map((c, i) => {
      const start = acc * 100;
      acc += c.ratio;
      const end = i === items.length - 1 ? 100 : acc * 100;
      return `var(${colors[i % colors.length]}) ${start.toFixed(2)}% ${end.toFixed(2)}%`;
    }).join(', ')
    : 'var(--sink) 0% 100%';

  const wrap = document.createElement('div');
  wrap.className = 'stat-chart';
  const totalLabel = formatStatAmount(total);
  const totalDensity = totalLabel.length >= 9
    ? ' compact-2'
    : (totalLabel.length >= 7 ? ' compact-1' : '');
  wrap.innerHTML = `
    <div class="stat-donut" style="background: conic-gradient(${stops})">
      <div class="stat-donut-hole">
        <span>${isIncome ? '收入' : '支出'}</span>
        <b class="${totalDensity.trim()}">${totalLabel}</b>
      </div>
    </div>
    <div class="stat-legend"></div>`;
  const legend = wrap.querySelector('.stat-legend');

  items.forEach((c, i) => {
    const cat = c.isOther ? { name: '其他', icon: '⋯' } : statCatOf(c.name, isIncome);
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'stat-legend-row' + (c.isOther ? ' other' : '');
    row.innerHTML = `
      <span class="stat-legend-dot" style="background: var(${colors[i % colors.length]})"></span>
      <span class="stat-legend-name">${escapeHtml(cat.icon)} ${escapeHtml(cat.name)}</span>
      <span class="stat-legend-ratio">${Math.round(c.ratio * 100)}%</span>
      <span class="stat-legend-amount${isIncome ? ' income' : ''}">${isIncome ? '+¥' : '¥'}${Core.fmtAmountCompact(c.amount)}</span>`;
    const children = c.isOther
      ? (c.memberItems || []).map((item) => ({
          name: item.name,
          amount: item.amount,
          isOtherMember: true,
        }))
      : statCategoryChildren(c);
    const expandKey = statsCatExpansionKey(
      range,
      type,
      c.isOther ? '__other_group__' : c.name
    );
    const expanded = !!state.statsExpandedCats[expandKey];
    if (children.length) {
      row.classList.add('expandable');
      row.classList.toggle('expanded', expanded);
      row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      row.innerHTML = `
        <span class="stat-legend-dot" style="background: var(${colors[i % colors.length]})"></span>
        <span class="stat-legend-name">${escapeHtml(cat.icon)} ${escapeHtml(cat.name)}</span>
        <span class="stat-legend-toggle" aria-hidden="true">›</span>
        <span class="stat-legend-ratio">${Math.round(c.ratio * 100)}%</span>
        <span class="stat-legend-amount${isIncome ? ' income' : ''}">${isIncome ? '+¥' : '¥'}${Core.fmtAmountCompact(c.amount)}</span>`;
      row.addEventListener('click', () => {
        state.statsExpandedCats[expandKey] = !state.statsExpandedCats[expandKey];
        renderStatCats(pane, list, type, range);
        if (range === state.statsRange) syncStatsCarouselLayout(true);
      });
    } else {
      row.innerHTML = `
        <span class="stat-legend-dot" style="background: var(${colors[i % colors.length]})"></span>
        <span class="stat-legend-name">${escapeHtml(cat.icon)} ${escapeHtml(cat.name)}</span>
        <span class="stat-legend-toggle stat-legend-toggle-placeholder" aria-hidden="true"></span>
        <span class="stat-legend-ratio">${Math.round(c.ratio * 100)}%</span>
        <span class="stat-legend-amount${isIncome ? ' income' : ''}">${isIncome ? '+¥' : '¥'}${Core.fmtAmountCompact(c.amount)}</span>`;
      row.addEventListener('click', () => {
        jumpFromStats(range, c.name, isIncome, {
          categoryGroup: [],
        });
      });
    }
    legend.appendChild(row);
    if (children.length && expanded) {
      children.forEach((child) => {
        const subRow = document.createElement('button');
        subRow.type = 'button';
        subRow.className = `stat-legend-row stat-legend-child${child.isUnassigned ? ' unassigned' : ''}`;
        subRow.innerHTML = `
          <span class="stat-legend-toggle stat-legend-child-mark" aria-hidden="true">↳</span>
          <span class="stat-legend-name">${escapeHtml(child.name)}</span>
          <span class="stat-legend-amount${isIncome ? ' income' : ''}">${isIncome ? '+¥' : '¥'}${Core.fmtAmountCompact(child.amount)}</span>`;
        subRow.addEventListener('click', () => {
          if (child.isOtherMember) {
            jumpFromStats(range, child.name, isIncome);
            return;
          }
          jumpFromStats(range, c.name, isIncome, {
            subcategory: child.isUnassigned ? NO_SUBCATEGORY_FILTER : child.name,
          });
        });
        legend.appendChild(subRow);
      });
    }
  });
  box.appendChild(wrap);
}

function renderStatDays(pane, days, meta = {}) {
  const box = pane.querySelector('.stat-days');
  const footer = pane.querySelector('.stat-days-footer');
  const picker = pane.querySelector('.stat-days-picker');
  const yAxis = pane.querySelector('.stat-days-y-axis');
  const xAxis = pane.querySelector('.stat-days-x-axis');
  const grid = pane.querySelector('.stat-days-grid');
  const averageLine = pane.querySelector('.stat-days-average');
  const sectionTitle = pane.querySelector('.stat-days-section .stat-section-title');
  box.innerHTML = '';
  footer.innerHTML = '';
  picker.innerHTML = '';
  yAxis.innerHTML = '';
  xAxis.innerHTML = '';
  grid.innerHTML = '';
  averageLine.classList.add('hidden');
  const spanDays = Number(meta.spanDays) || (Array.isArray(days) ? days.length : 0);
  const useMonths = spanDays > 45 && meta.from != null && meta.to != null;
  const series = useMonths
    ? Core.monthlyExpenseSeries(days, meta.from, meta.to)
    : (Array.isArray(days) ? days : []).map((row) => ({ ...row, isMonth: false }));
  if (!series.length) return;

  if (sectionTitle) sectionTitle.textContent = useMonths ? '每月花了多少' : '每天花了多少';
  const metrics = Core.dayChartMetrics(series);
  const { max, maxIndex, average, axisMax } = metrics;
  const first = new Date(series[0].day);
  const last = new Date(series[series.length - 1].day);
  const sameYear = first.getFullYear() === last.getFullYear();
  const monthPointLabel = (ts) => {
    const d = new Date(ts);
    return sameYear
      ? `${d.getMonth() + 1}月`
      : `${d.getFullYear()}年${d.getMonth() + 1}月`;
  };
  const pointLabel = (ts) => (useMonths ? monthPointLabel(ts) : fmtDayShort(ts));
  box.classList.remove('show-values');
  box.classList.toggle('monthly', useMonths);
  box.setAttribute('aria-label', useMonths
    ? '每月支出柱状图，点按月份查看金额'
    : '每日支出柱状图，点按日柱查看金额');
  const cols = [];

  const selectDay = (index) => {
    cols.forEach((col, i) => col.classList.toggle('active', i === index));
    const item = series[index];
    const lead = index === maxIndex
      ? (useMonths ? '最高支出月' : '最高支出日')
      : (useMonths ? '当月支出' : '当天支出');
    picker.innerHTML = `<span>${lead}</span>
      <span class="stat-day-picker-result">
        <b>${pointLabel(item.day)} · ${formatStatAmount(item.expense)}</b>
        <button type="button" class="stat-day-jump"${item.expense > 0 ? '' : ' disabled'}>
          ${item.expense > 0 ? '查看明细 ›' : '无明细'}
        </button>
      </span>`;
    const jump = picker.querySelector('.stat-day-jump');
    if (jump && item.expense > 0) {
      jump.addEventListener('click', () => jumpToExpenseDay(
        item.day,
        useMonths ? item.endDay : item.day
      ));
    }
  };

  series.forEach((d, index) => {
    const col = document.createElement('button');
    col.type = 'button';
    col.className = 'stat-day-col'
      + (index === maxIndex ? ' max' : '')
      + (index === 0 ? ' edge-start' : '')
      + (index === series.length - 1 ? ' edge-end' : '');
    col.dataset.day = String(d.day);
    col.dataset.granularity = useMonths ? 'month' : 'day';
    col.title = useMonths
      ? `${d.year}年${d.month}月：${formatStatAmount(d.expense)}`
      : `${fmtDayLabel(d.day)}：${formatStatAmount(d.expense)}`;
    col.setAttribute('aria-label', useMonths
      ? `${d.year}年${d.month}月支出${Core.fmtAmountCompact(d.expense)}元`
      : `${fmtDayShort(d.day)}支出${Core.fmtAmountCompact(d.expense)}元`);
    const ratio = axisMax > 0 ? d.expense / axisMax : 0;
    col.style.setProperty('--value-bottom', `${ratio * 100}%`);
    col.innerHTML = `
      <span class="stat-day-value${index === maxIndex ? ' max-value' : ''}">${d.expense > 0 ? formatStatAmount(d.expense) : ''}</span>
      <span class="stat-day-bar${d.expense > 0 ? '' : ' zero'}"></span>`;
    const bar = col.querySelector('.stat-day-bar');
    bar.style.height = `${d.expense > 0 ? Math.max(2, ratio * 100) : 0.8}%`;
    col.addEventListener('click', () => selectDay(index));
    cols.push(col);
    box.appendChild(col);
  });
  selectDay(maxIndex >= 0 ? maxIndex : 0);

  const axisValue = (value) => formatStatAmount(value);
  yAxis.innerHTML = axisMax > 0
    ? `<span style="top:0">${axisValue(axisMax)}</span>
       <span style="top:50%">${axisValue(axisMax / 2)}</span>
       <span style="bottom:0">¥0</span>`
    : '<span style="bottom:0">¥0</span>';

  let xIndexes;
  if (useMonths) {
    const canShowAll = series.length <= 12 && window.innerWidth > 360;
    const maxLabels = canShowAll ? series.length : Math.min(6, series.length);
    if (series.length <= maxLabels) {
      xIndexes = series.map((_, index) => index);
    } else {
      xIndexes = Array.from({ length: maxLabels }, (_, i) =>
        Math.round(i * (series.length - 1) / Math.max(1, maxLabels - 1)));
      xIndexes = Array.from(new Set(xIndexes));
    }
  } else {
    xIndexes = series.length <= 7
      ? series.map((_, index) => index)
      : [0, Math.floor((series.length - 1) / 2), series.length - 1];
  }
  xIndexes.forEach((index, labelIndex) => {
    const span = document.createElement('span');
    if (useMonths) {
      const d = new Date(series[index].day);
      span.textContent = (sameYear && series.length <= 12)
        ? `${d.getMonth() + 1}月`
        : `${String(d.getFullYear()).slice(-2)}/${d.getMonth() + 1}`;
    } else {
      span.textContent = series.length <= 7
        ? String(new Date(series[index].day).getDate())
        : fmtDayShort(series[index].day);
    }
    span.style.left = `${index / Math.max(1, series.length - 1) * 100}%`;
    if (index === 0) span.style.transform = 'none';
    else if (labelIndex === xIndexes.length - 1) span.style.transform = 'translateX(-100%)';
    xAxis.appendChild(span);
  });

  if (average > 0 && axisMax > 0) {
    const ratio = Math.max(0, Math.min(1, average / axisMax));
    averageLine.style.top = `${24 + (1 - ratio) * 126}px`;
    averageLine.querySelector('span').textContent =
      `${useMonths ? '月均' : '日均'} ${formatStatAmount(average)}`;
    averageLine.classList.toggle('label-left', maxIndex > (series.length - 1) / 2);
    averageLine.classList.remove('hidden');
  }

  const dayLabel = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
  const left = document.createElement('span');
  const right = document.createElement('span');
  if (useMonths) {
    const startText = `${first.getFullYear()}年${first.getMonth() + 1}月`;
    const endText = sameYear
      ? `${last.getMonth() + 1}月`
      : `${last.getFullYear()}年${last.getMonth() + 1}月`;
    left.textContent = series.length > 1 ? `${startText}–${endText}` : startText;
    right.textContent = max > 0
      ? `共 ${series.length} 个月 · 最高 ${pointLabel(series[maxIndex].day)} ${formatStatAmount(max)}`
      : `共 ${series.length} 个月 · 暂无支出`;
  } else {
    left.textContent = series.length > 1
      ? `${dayLabel(first)}–${dayLabel(last)}`
      : dayLabel(first);
    right.textContent = max > 0
      ? `共 ${series.length} 天 · 最高 ${fmtDayShort(series[maxIndex].day)} ${formatStatAmount(max)}`
      : `共 ${series.length} 天 · 暂无支出`;
  }
  footer.appendChild(left);
  footer.appendChild(right);
}

/* ---------- 9.2 我的页 ---------- */

/* ---------- 9.25 提醒：到点弹提示 ----------
 * 现实的限制：**页面被完全关掉之后没法提醒**，浏览器不给网页这个能力。
 * 页面开着（哪怕切到别的标签）就能响。
 * 做法：每 30 秒查一次，到点的条目弹顶部横幅，顺便发一条系统通知（如果用户允许）。
 */
let remindQueue = [];
let remindTimer = null;

function showRemindBanner(items) {
  remindQueue = items.slice();
  renderRemindBanner();
}

function renderRemindBanner() {
  const el = $('#remind-banner');
  const n = remindQueue[0];
  if (!n) { el.classList.add('hidden'); return; }
  $('#remind-title').textContent = remindQueue.length > 1
    ? `提醒 · 还有 ${remindQueue.length - 1} 条`
    : '提醒';
  $('#remind-text').textContent = (n.remark ? n.remark + '：' : '') + n.text;
  el.classList.remove('hidden');
}

function notifyPreferenceEnabled() {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  const value = prefs.getValue('notify', '');
  if (!value) {
    // 兼容旧版：以前只要给了浏览器权限就会发系统通知。
    prefs.setNotify(true);
    return true;
  }
  return value === 'on';
}

function notifySystem(items) {
  if (!notifyPreferenceEnabled()) return;
  items.forEach((n) => {
    try {
      new Notification('小可秒记 · 提醒', {
        body: (n.remark ? n.remark + '：' : '') + n.text,
        tag: 'miaojia-' + n.id,
      });
    } catch (err) {
      console.warn('系统通知发不出去', err);
    }
  });
}

// 查一遍有没有到点的。到点的立刻标记成"已弹过"，所以刷新页面也不会重复弹
async function checkReminders() {
  try {
    const notes = await dbGetAll('notes');
    const due = Core.dueReminders(notes, Date.now());
    if (!due.length) return;
    for (const n of due) await dbPut('notes', { ...n, remindDone: true });
    showRemindBanner(due);
    notifySystem(due);
    // 明细没打开时不必为了提醒去重画 4 个隐藏 Tab；下次进明细会自然重读。
    if ($('#page-detail').classList.contains('active')) await renderDetail();
  } catch (err) {
    console.error('检查提醒失败', err);
  }
}

function startReminderWatcher() {
  checkReminders();
  if (remindTimer) clearInterval(remindTimer);
  remindTimer = setInterval(checkReminders, 30000);
  // 从别的标签切回来时立刻查一次，不用等下一个 30 秒
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkReminders();
  });
}

$('#remind-ok').addEventListener('click', () => {
  remindQueue.shift();
  renderRemindBanner();
});
$('#remind-goto').addEventListener('click', () => {
  state.detailType = 'notes';
  state.detailTypeManual = true;
  prefs.setValue('detail-type', 'notes');
  syncTypeButtons();
  switchTab('page-detail');
  remindQueue.shift();
  renderRemindBanner();
});

function syncNotifyState() {
  const el = $('#notify-state');
  const btn = $('#notify-btn');
  if (!el || !btn) return;
  let enabled = false;
  let disabled = false;
  if (typeof Notification === 'undefined') {
    el.textContent = '浏览器不支持';
    disabled = true;
  } else if (Notification.permission === 'denied') {
    el.textContent = '浏览器已拒绝';
    disabled = true;
  } else if (Notification.permission === 'granted') {
    enabled = notifyPreferenceEnabled();
    el.textContent = enabled ? '已开启' : '已关闭';
  } else {
    el.textContent = '未开启';
  }
  btn.setAttribute('aria-checked', enabled ? 'true' : 'false');
  btn.setAttribute('aria-disabled', disabled ? 'true' : 'false');
}

async function toggleSystemNotifications() {
  if (typeof Notification === 'undefined') {
    showActionToast('当前浏览器不支持系统通知', '知道了', null, { hideAction: true, duration: 4000 });
    return;
  }
  if (Notification.permission === 'denied') {
    showActionToast('通知已被拒绝，请到浏览器设置开启', '知道了', null, { hideAction: true, duration: 6000 });
    return;
  }
  if (Notification.permission !== 'granted') {
    try {
      const permission = await Notification.requestPermission();
      prefs.setNotify(permission === 'granted');
      syncNotifyState();
      showActionToast(permission === 'granted'
        ? '通知已开启，页面内提醒仍会显示'
        : '未获通知权限，页面内提醒仍正常',
      '知道了', null, { hideAction: true, duration: 5000 });
    } catch (err) {
      console.warn('申请通知权限失败', err);
      showActionToast('通知申请失败，页面内提醒不受影响', '知道了', null, { hideAction: true, duration: 5000 });
    }
    return;
  }
  const next = !notifyPreferenceEnabled();
  prefs.setNotify(next);
  syncNotifyState();
  showActionToast(next ? '系统通知已开启' : '通知已关闭，页面内提醒仍会显示', null, null, {
    hideAction: true,
    duration: 3000,
  });
}

let testReminderPending = false;

function syncTestReminderState() {
  const btn = $('#test-remind-btn');
  const stateEl = $('#test-remind-state');
  if (!btn || !stateEl) return;
  btn.disabled = testReminderPending;
  stateEl.textContent = testReminderPending ? '已安排，等待中…' : '10 秒后弹一条';
}

function scheduleTestReminder() {
  if (testReminderPending) return;
  testReminderPending = true;
  syncTestReminderState();
  showUndo('10 秒后会弹一条测试提醒', null, { noUndo: true });
  setTimeout(() => {
    testReminderPending = false;
    syncTestReminderState();
    showRemindBanner([{ id: 0, text: '这是一条测试提醒', remark: '' }]);
  }, 10000);
}

/* ---------- 9.26 键盘遮挡 & Service Worker ---------- */
// 手机键盘弹起来时会盖住半个屏幕。给 body 挂一个标记，样式里把底部导航藏掉，
// 输入区就能多出一截空间。
function setupKeyboardHandling() {
  const vv = typeof window !== 'undefined' && window.visualViewport;
  if (!vv) return; // 桌面浏览器没有这个 API，不影响
  /* **这里故意不做 scrollTo(0)**：浏览器本来就会把当前聚焦的那个框滚进可视区，
   * 我们再强制滚回顶部就是两股力量打架，看起来是"页面被猛地顶一下"。
   * 空间问题交给 body.kb-open 那套紧凑样式解决——
   * 内容装得下就不需要任何滚动。 */
  let kbTimer = null;
  let kbState = false; // 我们"认为"的键盘状态（和 body 上的类保持一致）
  const apply = () => {
    // 布局视口和可视视口差得多 = 键盘弹起来了
    const keyboardOpen = (window.innerHeight - vv.height) > 120;
    // 键盘高度写进 CSS 变量：输入卡是独立弹层，靠 padding-bottom 抬到键盘之上，
    // **页面本身一点都不动**（这是"不再抖"的关键）
    try {
      const kbH = Math.max(0, window.innerHeight - vv.height - (vv.offsetTop || 0));
      document.documentElement.style.setProperty('--kb-h', kbH + 'px');
    } catch (err) { /* 忽略 */ }
    if (keyboardOpen) {
      // 弹起来就立刻生效
      if (kbTimer) { clearTimeout(kbTimer); kbTimer = null; }
      if (!kbState) {
        kbState = true;
        document.body.classList.add('kb-open');
      }
      return;
    }
    // **收起时等一下再撤**：换分类时旧输入框被替换掉，键盘会瞬间收一下又弹起来。
    // 立刻撤掉 kb-open 的话，页头会"唰"地展开再收回——真机上就是整个页面上下波动。
    if (!kbState || kbTimer) return; // 已经安排收起了，别重复排
    kbTimer = setTimeout(() => {
      kbTimer = null;
      kbState = false;
      document.body.classList.remove('kb-open');
    }, 250);
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
}

// 注册 Service Worker（离线可用 + 能装到主屏幕）。
// **file:// 下注册不了**，这是浏览器的限制，不是没做。
function registerServiceWorker() {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  if (location.protocol !== 'http:' && location.protocol !== 'https:') {
    console.info('当前是 ' + location.protocol + '，Service Worker 用不了（需要 http/https）。'
      + '想装到手机上，用本地服务器打开：python3 -m http.server 8080');
    return;
  }
  // 不监听 controllerchange 后强制刷新：旧的页面资源本身是网络优先，
  // 新 SW 接管时再 reload 会让同一次冷启动重复播放开屏。
  navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then((reg) => {
    // 每次回到前台都主动检查一次 sw.js 有没有更新
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch((err) => {
    console.warn('Service Worker 注册失败', err);
  });
}

/* ---------- 9.2 月度预算 ---------- */
const MONTHLY_BUDGET_ID = 'monthly';
const BUDGET_ALERT_LOG_KEY = 'miaojia-budget-alert-log-v1';
let budgetDraft = null;

function normalizeBudget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const total = Math.max(0, Number(raw.total) || 0);
  const seen = new Set();
  const categories = [];
  (Array.isArray(raw.categories) ? raw.categories : []).forEach((item) => {
    const categoryId = item && item.categoryId;
    const amount = Math.max(0, Number(item && item.amount) || 0);
    if (categoryId == null || !amount || seen.has(categoryId)) return;
    seen.add(categoryId);
    categories.push({ categoryId, amount });
  });
  const nodes = Array.from(new Set((Array.isArray(raw.reminder && raw.reminder.nodes)
    ? raw.reminder.nodes : [])
    .map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 999)))
    .sort((a, b) => a - b);
  if (!total && !categories.length) return null;
  return {
    id: String(raw.id || MONTHLY_BUDGET_ID),
    total,
    categories,
    reminder: {
      enabled: !!(raw.reminder && raw.reminder.enabled) && nodes.length > 0,
      nodes: nodes.length ? nodes : [80, 100],
    },
    updatedAt: Math.max(0, Number(raw.updatedAt) || 0),
  };
}

async function getMonthlyBudget(bookId = state.currentBookId) {
  const id = Core.budgetIdForBook(bookId);
  const rows = await dbGetAll('budgets');
  return normalizeBudget(rows.find((row) => row && row.id === id));
}

async function saveMonthlyBudget(budget, bookId = state.currentBookId) {
  const id = Core.budgetIdForBook(bookId);
  if (budget) await dbPut('budgets', { ...budget, id });
  else await dbDelete('budgets', id);
}

function readBudgetAlertLog() {
  const store = safeStorage();
  if (!store) return [];
  try {
    const list = JSON.parse(store.getItem(BUDGET_ALERT_LOG_KEY) || '[]');
    return Array.isArray(list) ? list.map(String) : [];
  } catch (e) {
    return [];
  }
}

function writeBudgetAlertLog(keys) {
  const store = safeStorage();
  if (!store) return;
  try {
    store.setItem(BUDGET_ALERT_LOG_KEY, JSON.stringify(Array.from(new Set(keys)).slice(-500)));
  } catch (e) { /* 隐私模式忽略 */ }
}

function removeBudgetAlertKeys(keys) {
  if (!Array.isArray(keys) || !keys.length) return;
  const remove = new Set(keys);
  writeBudgetAlertLog(readBudgetAlertLog().filter((key) => !remove.has(key)));
}

function budgetAlertText(label, metric) {
  if (!metric) return '';
  const base = `${label}预算已用 ${metric.percent}%`;
  return metric.over > 0
    ? `${base}，超支 ¥${fmtAmount(metric.over)}`
    : `${base}，剩余 ¥${fmtAmount(metric.remaining)}`;
}

async function prepareBudgetAlertsForRecord(record, excludeRecordId = null) {
  if (!record || record.kind === 'income' || !(Number(record.amount) > 0)) return null;
  try {
    const bookId = Core.recordBookId(record);
    const budget = await getMonthlyBudget(bookId);
    if (!budget || !budget.reminder.enabled || !budget.reminder.nodes.length) return null;
    const records = bookEntries(await dbGetAll('records'), bookId)
      .filter((row) => excludeRecordId == null || Number(row.id) !== Number(excludeRecordId));
    const progress = Core.monthlyBudgetProgress(records, CATEGORIES, budget, record.date);
    const monthKey = progress.window.key;
    const keyPrefix = bookId === Core.DEFAULT_BOOK_ID ? '' : `${bookId}|`;
    const existing = new Set(readBudgetAlertLog());
    const crossings = [];
    if (progress.total) {
      const after = progress.total.spent + record.amount;
      const node = Core.crossedBudgetNode(progress.total.spent, after, budget.total, budget.reminder.nodes);
      const key = `${keyPrefix}${monthKey}|total|${node}`;
      if (node && !existing.has(key)) {
        crossings.push({
          key,
          label: '总',
          metric: Core.budgetMetric(after, budget.total),
        });
      }
    }
    const cat = topCatsOfKind('expense').find((c) => c.name === record.category);
    const catBudget = cat
      ? progress.categories.find((row) => row.categoryId === cat.id)
      : null;
    if (catBudget) {
      const after = catBudget.spent + record.amount;
      const node = Core.crossedBudgetNode(catBudget.spent, after, catBudget.budget, budget.reminder.nodes);
      const key = `${keyPrefix}${monthKey}|category:${cat.id}|${node}`;
      if (node && !existing.has(key)) {
        crossings.push({
          key,
          label: cat.name,
          metric: Core.budgetMetric(after, catBudget.budget),
        });
      }
    }
    return crossings.length ? { monthKey, crossings } : null;
  } catch (e) {
    console.warn('预算提醒计算失败', e);
    return null;
  }
}

function commitBudgetAlerts(prepared) {
  if (!prepared || !prepared.crossings.length) return { message: '', keys: [], level: 'info' };
  const keys = prepared.crossings.map((item) => item.key);
  writeBudgetAlertLog(readBudgetAlertLog().concat(keys));
  return {
    message: prepared.crossings.map((item) => budgetAlertText(item.label, item.metric)).join('；'),
    keys,
    level: prepared.crossings.some((item) => item.metric.level === 'over')
      ? 'error'
      : (prepared.crossings.some((item) => item.metric.level === 'warn') ? 'warning' : 'info'),
  };
}

function syncBudgetMineSummary(budget) {
  const el = $('#budget-summary');
  if (!el) return;
  const activeCategoryIds = new Set(topCatsOfKind('expense').map((cat) => cat.id));
  const activeCategoryCount = budget
    ? budget.categories.filter((item) => activeCategoryIds.has(item.categoryId)).length
    : 0;
  if (!budget || (!budget.total && !activeCategoryCount)) {
    el.textContent = '未设置';
    return;
  }
  const parts = [];
  if (budget.total > 0) parts.push(`¥${fmtAmount(budget.total)}/月`);
  else parts.push(`${activeCategoryCount} 个分类`);
  if (budget.reminder.enabled) parts.push(`节点 ${budget.reminder.nodes.join('% / ')}%`);
  el.textContent = parts.join(' · ');
}

function normalizeBudgetNodes(nodes) {
  return Array.from(new Set((nodes || []).map(Number)
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 999)))
    .sort((a, b) => a - b);
}

function renderBudgetNodeChips() {
  const box = $('#budget-node-chips');
  if (!box || !budgetDraft) return;
  box.innerHTML = '';
  budgetDraft.reminder.nodes.forEach((node) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'budget-node-chip';
    btn.dataset.node = String(node);
    btn.innerHTML = `<span>${node}%</span><b aria-hidden="true">×</b>`;
    btn.setAttribute('aria-label', `移除 ${node}% 提醒节点`);
    btn.addEventListener('click', () => {
      budgetDraft.reminder.nodes = budgetDraft.reminder.nodes.filter((n) => n !== node);
      renderBudgetNodeChips();
    });
    box.appendChild(btn);
  });
  if (!budgetDraft.reminder.nodes.length) {
    box.innerHTML = '<span class="budget-node-empty">还没有提醒节点</span>';
  }
}

function syncBudgetReminderEditor() {
  const btn = $('#budget-reminder-toggle');
  const editor = $('#budget-node-editor');
  if (!btn || !editor || !budgetDraft) return;
  const on = !!budgetDraft.reminder.enabled;
  btn.setAttribute('aria-checked', on ? 'true' : 'false');
  editor.classList.toggle('hidden', !on);
  renderBudgetNodeChips();
}

function readBudgetAmountInput(input) {
  if (!input) return { value: 0, invalid: false };
  const raw = String(input.value || '').trim();
  if (!raw) return { value: 0, invalid: false };
  const n = Number(raw);
  return { value: n, invalid: !Number.isFinite(n) || n < 0 };
}

function updateBudgetSumHint() {
  const hint = $('#budget-sum-hint');
  if (!hint) return;
  const total = readBudgetAmountInput($('#budget-total-input')).value || 0;
  let sum = 0;
  document.querySelectorAll('[data-budget-cat-input]').forEach((input) => {
    const read = readBudgetAmountInput(input);
    if (!read.invalid) sum += read.value;
  });
  if (!sum) {
    hint.textContent = '';
    hint.className = 'budget-sum-hint';
    return;
  }
  const over = total > 0 && sum > total;
  hint.textContent = `分类预算合计：¥${fmtAmount(sum)}${over ? `，高于总预算 ¥${fmtAmount(sum - total)}` : ''}`;
  hint.className = 'budget-sum-hint' + (over ? ' warn' : '');
}

function budgetHistoryText(average, total = false) {
  const history = budgetDraft && budgetDraft.history;
  const value = Number(average) || 0;
  if (!history || !(history.months > 0) || !(value > 0)) return '';
  if (total) {
    return history.months === 1
      ? `历史参考：上月总支出 ¥${fmtAmount(value)}`
      : `历史参考：近${history.months}月总支出均值 ¥${fmtAmount(value)}`;
  }
  return history.months === 1
    ? `上月支出 ¥${fmtAmount(value)}`
    : `近${history.months}月均值 ¥${fmtAmount(value)}`;
}

function syncBudgetHistoryHint() {
  const el = $('#budget-total-history');
  if (!el) return;
  const text = budgetDraft ? budgetHistoryText(budgetDraft.history && budgetDraft.history.total, true) : '';
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

function renderBudgetCategoryInputs() {
  const box = $('#budget-cat-inputs');
  if (!box || !budgetDraft) return;
  box.innerHTML = '';
  const cats = topCatsOfKind('expense');
  if (!cats.length) {
    box.innerHTML = '<div class="budget-cat-empty">还没有支出分类</div>';
    return;
  }
  cats.forEach((cat) => {
    const row = document.createElement('label');
    row.className = 'budget-cat-input-row';
    const amount = budgetDraft.categories.get(cat.id) || '';
    const avg = budgetDraft.history && budgetDraft.history.byCategory.get(cat.id);
    const historyText = budgetHistoryText(avg);
    row.innerHTML = `
      <span class="budget-cat-input-main">
        <span class="budget-cat-input-name">${escapeHtml(cat.icon || '')} ${escapeHtml(cat.name)}</span>
        ${historyText ? `<span class="budget-cat-history">${escapeHtml(historyText)}</span>` : ''}
      </span>
      <span class="budget-cat-money"><i>¥</i><input class="text-input budget-cat-input"
        type="number" inputmode="decimal" min="0" step="0.01" placeholder="不设置"
        data-budget-cat-input="${escapeHtml(cat.id)}" value="${amount ? escapeHtml(fmtAmount(amount)) : ''}"></span>`;
    box.appendChild(row);
  });
  updateBudgetSumHint();
}

async function openBudgetModal() {
  const bookId = state.currentBookId;
  const [budget, records] = await Promise.all([
    getMonthlyBudget(bookId),
    dbGetAll('records').then((rows) => bookEntries(rows, bookId)),
  ]);
  const history = Core.budgetHistoryAverages(records, CATEGORIES, Date.now(), 3);
  const historyByCategory = new Map(history.categories.map((row) => [row.categoryId, row.average]));
  const existingNodes = normalizeBudgetNodes(budget && budget.reminder && budget.reminder.nodes);
  budgetDraft = {
    total: budget && budget.total > 0 ? String(budget.total) : '',
    categories: new Map((budget && budget.categories || [])
      .map((item) => [item.categoryId, item.amount])),
    reminder: {
      enabled: !!(budget && budget.reminder && budget.reminder.enabled),
      nodes: existingNodes.length ? existingNodes : [80, 100],
    },
    history: {
      months: history.months,
      total: history.total,
      byCategory: historyByCategory,
    },
  };
  $('#budget-total-input').value = budgetDraft.total;
  $('#budget-modal .modal-title').textContent = `每月预算 · ${currentBook().name}`;
  $('#budget-node-input').value = '';
  syncBudgetHistoryHint();
  renderBudgetCategoryInputs();
  syncBudgetReminderEditor();
  $('#budget-modal').classList.remove('hidden');
  if (!isTouchDevice()) $('#budget-total-input').focus({ preventScroll: true });
}

function closeBudgetModal() {
  $('#budget-modal').classList.add('hidden');
  budgetDraft = null;
}

async function saveBudgetSettings() {
  if (!budgetDraft) return;
  const totalRead = readBudgetAmountInput($('#budget-total-input'));
  if (totalRead.invalid) {
    showToast('总预算需要填写不小于 0 的数字', 'warning');
    return;
  }
  const categories = [];
  let invalid = false;
  document.querySelectorAll('[data-budget-cat-input]').forEach((input) => {
    const read = readBudgetAmountInput(input);
    if (read.invalid) {
      invalid = true;
      return;
    }
    const id = Number(input.dataset.budgetCatInput);
    if (read.value > 0 && Number.isFinite(id)) categories.push({ categoryId: id, amount: read.value });
  });
  if (invalid) {
    showToast('分类预算需要填写不小于 0 的数字', 'warning');
    return;
  }
  const nodes = normalizeBudgetNodes(budgetDraft.reminder.nodes);
  const reminderEnabled = !!budgetDraft.reminder.enabled;
  if (reminderEnabled && !nodes.length) {
    showToast('开启预算提醒后，请至少添加一个提醒节点', 'warning');
    return;
  }
  const bookId = state.currentBookId;
  const before = await getMonthlyBudget(bookId);
  const next = normalizeBudget({
    id: Core.budgetIdForBook(bookId),
    total: totalRead.value,
    categories,
    reminder: { enabled: reminderEnabled, nodes },
    updatedAt: Date.now(),
  });
  await saveMonthlyBudget(next, bookId);
  writeBudgetAlertLog([]);
  closeBudgetModal();
  await renderMine();
  if ($('#page-stats').classList.contains('active')) await renderStats();
  showUndo(next ? '已保存每月预算' : '已清除每月预算', async () => {
    await saveMonthlyBudget(before, bookId);
    writeBudgetAlertLog([]);
    await renderMine();
    if ($('#page-stats').classList.contains('active')) await renderStats();
  }, { duration: 4000 });
}

function addBudgetNodeFromInput() {
  if (!budgetDraft) return;
  const input = $('#budget-node-input');
  const raw = String(input.value || '').trim();
  const node = Number(raw);
  if (!raw || !Number.isInteger(node) || node < 1 || node > 999) {
    showToast('提醒节点需要填写 1～999 的整数百分比', 'warning');
    return;
  }
  if (budgetDraft.reminder.nodes.includes(node)) {
    showToast(`已经有 ${node}% 这个提醒节点`, 'warning');
    return;
  }
  if (budgetDraft.reminder.nodes.length >= 6) {
    showToast('最多设置 6 个提醒节点', 'warning');
    return;
  }
  budgetDraft.reminder.nodes = normalizeBudgetNodes(budgetDraft.reminder.nodes.concat([node]));
  input.value = '';
  renderBudgetNodeChips();
}

/* ---------- 9.3 数据备份（导出 / 导入） ----------
 * 这是整个项目唯一的数据保险：数据只在本机 IndexedDB 里，
 * 清缓存、换设备、卸载都会没。导出就是一个能存到别处的 JSON 文件。
 */
const BACKUP_APP = 'xiaoke-miaojia';
const BACKUP_VERSION = 3;
const BACKUP_META_KEY = 'miaojia-backup-meta-v1';
let backupReminderTimer = 0;

function defaultBackupMeta() {
  return {
    version: 1,
    lastBackupAt: 0,
    dirtyChanges: 0,
    lastReminderAt: 0,
    dismissedUntil: 0,
  };
}

function readBackupMeta() {
  const store = safeStorage();
  if (!store) return defaultBackupMeta();
  try {
    const got = JSON.parse(store.getItem(BACKUP_META_KEY) || 'null');
    if (!got || typeof got !== 'object') return defaultBackupMeta();
    return {
      version: 1,
      lastBackupAt: Math.max(0, Number(got.lastBackupAt) || 0),
      dirtyChanges: Math.max(0, Number(got.dirtyChanges) || 0),
      lastReminderAt: Math.max(0, Number(got.lastReminderAt) || 0),
      dismissedUntil: Math.max(0, Number(got.dismissedUntil) || 0),
    };
  } catch (e) {
    return defaultBackupMeta();
  }
}

function writeBackupMeta(meta) {
  const store = safeStorage();
  if (!store) return;
  try { store.setItem(BACKUP_META_KEY, JSON.stringify(meta)); } catch (e) { /* 隐私模式忽略 */ }
}

function isBackupTrackedStore(store) {
  return store === 'records' || store === 'notes' || store === 'categories'
    || store === 'budgets' || store === 'books';
}

function noteBackupMutation(store) {
  if (!backupTrackingReady || !isBackupTrackedStore(store)) return;
  const meta = readBackupMeta();
  meta.dirtyChanges += 1;
  writeBackupMeta(meta);
  scheduleBackupReminderCheck();
}

function formatBackupMoment(ts) {
  const d = new Date(ts);
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const day = d.getFullYear() === now.getFullYear()
    ? `${d.getMonth() + 1}月${d.getDate()}日`
    : `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return `${day} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function syncBackupSafetyUI(bills, notes) {
  const el = $('#backup-status-state');
  const note = $('#backup-status-note');
  if (!el || !note) return;
  const meta = readBackupMeta();
  const state = Core.backupReminderState({
    lastBackupAt: meta.lastBackupAt,
    dirtyChanges: meta.dirtyChanges,
    recordCount: bills.length,
    noteCount: notes.length,
    lastReminderAt: meta.lastReminderAt,
    dismissedUntil: meta.dismissedUntil,
  });
  let text = '尚未备份';
  if (!state.entryCount) {
    text = '暂无记录，暂时不需要备份';
  } else if (meta.lastBackupAt) {
    text = `上次备份：${formatBackupMoment(meta.lastBackupAt)}${meta.dirtyChanges ? ` · ${meta.dirtyChanges} 条新改动` : ''}`;
  } else if (state.needsBackup) {
    text = '尚未备份 · 建议现在导出';
  }
  el.textContent = text;
  note.classList.toggle('safety-warn', state.needsBackup);
}

async function markBackupCompleted(at = Date.now()) {
  const meta = readBackupMeta();
  meta.lastBackupAt = Math.max(0, Number(at) || Date.now());
  meta.dirtyChanges = 0;
  meta.lastReminderAt = 0;
  meta.dismissedUntil = 0;
  writeBackupMeta(meta);
  try {
    const [bills, notes] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
    syncBackupSafetyUI(bills, notes);
  } catch (e) { /* 页面可能正在退出，状态下一次进「我的」再刷新 */ }
}

function scheduleBackupReminderCheck(delay = 900) {
  clearTimeout(backupReminderTimer);
  backupReminderTimer = setTimeout(() => {
    checkBackupReminder().catch((e) => console.warn('备份提醒检查失败', e));
  }, delay);
}

async function checkBackupReminder() {
  if (!backupTrackingReady) return;
  const [bills, notes] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
  const meta = readBackupMeta();
  const state = Core.backupReminderState({
    lastBackupAt: meta.lastBackupAt,
    dirtyChanges: meta.dirtyChanges,
    recordCount: bills.length,
    noteCount: notes.length,
    lastReminderAt: meta.lastReminderAt,
    dismissedUntil: meta.dismissedUntil,
  });
  syncBackupSafetyUI(bills, notes);
  if (!state.canRemind) return;
  meta.lastReminderAt = Date.now();
  writeBackupMeta(meta);
  const text = state.reason === 'never'
    ? `已记 ${state.entryCount} 条，还没备份过`
    : state.reason === 'age'
      ? `距上次备份已 ${state.ageDays} 天`
      : `上次备份后已有 ${meta.dirtyChanges} 条改动`;
  showActionToast(text, '去备份', async () => {
    await exportBackup();
  }, { duration: 8000 });
}

async function ensurePersistentStorage() {
  if (!navigator.storage
      || typeof navigator.storage.persisted !== 'function'
      || typeof navigator.storage.persist !== 'function') return;
  try {
    if (!(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch (e) {
    // 浏览器拒绝或不支持时静默继续；真正的数据保障仍是导出备份。
  }
}

function backupStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

// 把全部数据表读出来打包。diag.html 也复用这段逻辑，所以放在能独立调用的地方
async function collectBackup() {
  const [recordsRaw, notesRaw, pendingRaw, categories, budgets, booksRaw] = await Promise.all([
    dbGetAll('records'), dbGetAll('notes'), dbGetAll('pending'), dbGetAll('categories'),
    dbGetAll('budgets'), dbGetAll('books'),
  ]);
  const books = normalizeBookRows(booksRaw);
  const bookIds = new Set(books.map((book) => book.id));
  const withBook = (row) => {
    const id = Core.recordBookId(row);
    if (bookIds.has(id)) return row.bookId ? row : { ...row, bookId: id };
    return { ...row, bookId: Core.DEFAULT_BOOK_ID };
  };
  const records = recordsRaw.map(withBook);
  const notes = notesRaw.map(({ bookId, ...row }) => row);
  const pending = pendingRaw.map(withBook);
  return {
    app: BACKUP_APP,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    counts: {
      records: records.length,
      notes: notes.length,
      pending: pending.length,
      categories: categories.length,
      budgets: budgets.length,
      books: books.length,
    },
    data: { records, notes, pending, categories, budgets, books },
  };
}

/* 存文件。优先用系统的「另存为」让用户自己选位置；
 * 浏览器不支持（Safari / Firefox / file:// 下可能被拒）就退回普通下载。
 * 返回 'shared' | 'saved' | 'downloaded' | 'cancel'。 */
async function saveFile(filename, mime, ext, description, text) {
  if (isTouchDevice()
      && typeof File === 'function'
      && typeof navigator.share === 'function'
      && typeof navigator.canShare === 'function') {
    try {
      const file = new File([text], filename, { type: mime });
      const payload = { title: '小可秒记备份', files: [file] };
      if (navigator.canShare(payload)) {
        await navigator.share(payload);
        return 'shared';
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return 'cancel';
      console.warn('系统分享不可用，改用保存文件', err);
    }
  }
  if (typeof window !== 'undefined' && window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: filename,
        types: [{ description, accept: { [mime]: [ext] } }],
      });
      const w = await handle.createWritable();
      await w.write(text);
      await w.close();
      return 'saved';
    } catch (err) {
      // 用户自己点了取消，那就别偷偷下载一份
      if (err && err.name === 'AbortError') return 'cancel';
      console.warn('另存为不可用，退回普通下载', err);
    }
  }
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    if (a.remove) a.remove();
  }, 1000);
  return 'downloaded';
}

/* 给人看的表格：一条记录一行，Excel / Numbers 双击就能开。
 * 关键点：开头要加 UTF-8 BOM，否则 Excel 会把中文显示成乱码。 */
function buildCsv(payload) {
  const d = payload.data || {};
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  // 金额列**不加引号**，Excel 才会当数字（能直接求和）；支出带负号、收入是正数
  const escNum = (v) => (v === '' || v == null ? '' : String(v));
  const when = (ts) => {
    const x = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}`;
  };

  const rows = [];
  (d.records || []).forEach((r) => rows.push({
    kind: '记账',
    date: r.date,
    amount: (r.kind === 'income' ? '' : '-') + fmtAmount(r.amount),
    io: r.kind === 'income' ? '收入' : '支出',
    category: r.category || '',
    subcategory: r.subcategory || '',
    text: r.remark || '',
    remark: '',
  }));
  (d.notes || []).forEach((n) => rows.push({
    kind: '顺手记',
    date: n.date,
    amount: '',
    io: '',
    category: n.category || '',
    subcategory: n.subcategory || '',
    text: n.text || '',
    remark: n.remark || '',
  }));
  // 老备份里的「待分类」也当记账导出（那个概念已经取消，导入时会被并进记账）
  (d.pending || []).forEach((p) => rows.push({
    kind: '记账',
    date: p.date,
    amount: '-' + fmtAmount(p.amount),
    io: '支出',
    category: p.category || '',
    subcategory: '',
    text: p.remark || '',
    remark: '',
  }));
  rows.sort((a, b) => (b.date || 0) - (a.date || 0)); // 新的在上面，和应用里一致

  const lines = [['类型', '日期', '金额', '收支', '分类', '二级分类', '内容', '备注'].map(esc).join(',')];
  rows.forEach((r) => lines.push([
    esc(r.kind), esc(when(r.date)), escNum(r.amount), esc(r.io), esc(r.category), esc(r.subcategory), esc(r.text), esc(r.remark),
  ].join(',')));

  return '\uFEFF' + lines.join('\r\n') + '\r\n'; // BOM + CRLF，Excel 才认得
}

async function exportCsv() {
  try {
    const payload = await collectBackup();
    const got = await saveFile(`miaojia-${backupStamp()}.csv`, 'text/csv', '.csv', '表格（CSV）', buildCsv(payload));
    if (got === 'cancel') return;
    showUndo(got === 'shared'
      ? '已分享表格文件'
      : got === 'saved' ? '已保存表格' : '表格已下载', null, { noUndo: true });
  } catch (err) {
    console.error('导出表格失败', err);
    showFatal('导出表格失败：' + errDetail(err));
  }
}

async function exportBackup() {
  try {
    const payload = await collectBackup();
    const got = await saveFile(`miaojia-backup-${backupStamp()}.json`, 'application/json', '.json', '备份（JSON）',
      JSON.stringify(payload, null, 2));
    if (got === 'cancel') return;
    await markBackupCompleted();
    const counts = `记账 ${payload.counts.records} / 顺手记 ${payload.counts.notes}`;
    showUndo(got === 'saved'
      ? `备份已保存 · ${counts}`
      : got === 'shared' ? `备份已分享 · ${counts}` : `备份已下载 · ${counts}`,
    null, { noUndo: true });
  } catch (err) {
    console.error('导出失败', err);
    showFatal('导出失败：' + errDetail(err));
  }
}

function normalizeIncomingBackupData(data) {
  const books = normalizeBookRows(data && data.books);
  const ids = new Set(books.map((book) => book.id));
  const withBook = (row) => {
    const id = Core.recordBookId(row);
    return ids.has(id)
      ? { ...row, bookId: id }
      : { ...row, bookId: Core.DEFAULT_BOOK_ID };
  };
  const withoutBook = (row) => {
    const { bookId, ...rest } = row || {};
    return rest;
  };
  return {
    books,
    records: (data.records || []).map(withBook),
    notes: (data.notes || []).map(withoutBook),
    pending: (data.pending || []).map(withBook),
    categories: data.categories || [],
    budgets: data.budgets || [],
  };
}

// 导入：先确认，再整表覆盖；覆盖前把现在的数据留在内存里，出错了能退回去
async function importBackup(file) {
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch (err) {
    showToast('这不是合法的 JSON，没法导入', 'error', { duration: 5000 });
    return;
  }
  const data = payload && payload.data;
  if (!data || !Array.isArray(data.records) || !Array.isArray(data.categories)) {
    showToast('这不是小可秒记备份（缺少账目或分类）', 'error', { duration: 5500 });
    return;
  }

  const incoming = normalizeIncomingBackupData(data);
  // 老备份里可能还带 pending（旧版的「待分类」），导入后会并进记账，所以计在一起
  const fileBills = incoming.records.length + incoming.pending.length;
  const nowBills = (await dbGetAll('records')).length + (await dbGetAll('pending')).length;
  const yes = await appConfirm({
    title: '导入并覆盖当前数据？',
    message: `文件里：记账 ${fileBills} 条、顺手记 ${incoming.notes.length} 条、分类 ${incoming.categories.length} 个、账本 ${incoming.books.length} 个\n`
      + `现在有：记账 ${nowBills} 条、顺手记 ${(await dbGetAll('notes')).length} 条\n\n`
      + '导入会覆盖当前所有内容；完成后 3 秒内可以撤销。',
    confirmText: '导入',
    danger: true,
  });
  if (!yes) return;

  // 覆盖前先留一份现在的数据，导入出问题能退回去
  const before = await collectBackup();
  const metaBefore = readBackupMeta();
  const historyBefore = readCsvImportHistory();

  try {
    const stores = ['records', 'notes', 'pending', 'categories', 'budgets', 'books'];
    const rowsOf = {
      records: incoming.records,
      notes: incoming.notes,
      pending: incoming.pending,
      categories: incoming.categories,
      budgets: incoming.budgets,
      books: incoming.books,
    };
    for (const store of stores) {
      await dbClear(store);
      for (const row of rowsOf[store]) await dbAdd(store, row);
    }
    await loadBooks();
    await loadCategories();
    await foldPendingIntoRecords();
    await renderDetail();
    await renderMine();
    syncSortButtons();
    await markBackupCompleted(Date.parse(payload.exportedAt) || Date.now());
    writeCsvImportHistory([]);
    syncCsvImportHistoryUI();
    showUndo('已导入备份', async () => {
      await restoreBackup(before);
      writeBackupMeta(metaBefore);
      writeCsvImportHistory(historyBefore);
      syncCsvImportHistoryUI();
      const [bills, notes] = await Promise.all([dbGetAll('records'), dbGetAll('notes')]);
      syncBackupSafetyUI(bills, notes);
    });
  } catch (err) {
    console.error('导入失败', err);
    showFatal('导入失败：' + errDetail(err) + '\n数据可能只导入了一半，建议重新导入一次。');
  }
}

// 把一份备份写回去（导入的撤销也走这里）
async function restoreBackup(payload) {
  const d = normalizeIncomingBackupData(payload.data);
  await dbClear('records');
  await dbClear('notes');
  await dbClear('pending');
  await dbClear('categories');
  await dbClear('budgets');
  await dbClear('books');
  for (const row of d.records) await dbAdd('records', row);
  for (const row of d.notes) await dbAdd('notes', row);
  for (const row of d.pending) await dbAdd('pending', row);
  for (const row of d.categories) await dbAdd('categories', row);
  for (const row of d.budgets) await dbAdd('budgets', row);
  for (const row of d.books) await dbAdd('books', row);
  await loadBooks();
  await loadCategories();
  await foldPendingIntoRecords();
  await renderDetail();
  await renderMine();
}

/* ---------- 9.4 通用 CSV 导入 ---------- */
let csvImportState = null;
let csvPickState = null;

async function decodeCsvFileText(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch (err) {
    try {
      return new TextDecoder('gb18030').decode(bytes).replace(/^\uFEFF/, '');
    } catch (fallbackErr) {
      return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
    }
  }
}

function csvColumnLabel(index) {
  if (!csvImportState || index == null || index < 0) return '未选择';
  const name = csvImportState.parsed.header[index];
  return name ? name : `第 ${index + 1} 列`;
}

function csvTypeRuleLabel(mapping) {
  if (!mapping) return '未选择';
  if (mapping.typeMode === 'column') return csvColumnLabel(mapping.type);
  if (mapping.typeMode === 'sign') return '按金额正负判断';
  if (mapping.typeMode === 'income') return '全部算作收入';
  return '全部算作支出';
}

function fmtCsvDateTime(ts, time) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return time ? `${day} ${p(d.getHours())}:${p(d.getMinutes())}` : day;
}

function csvFirstDataRow() {
  if (!csvImportState) return [];
  return (csvImportState.parsed.rows || []).find((row) => (row || [])
    .some((cell) => String(cell).trim() !== '')) || [];
}

function csvPickColumns() {
  if (!csvImportState) return [];
  const { header } = csvImportState.parsed;
  const first = csvFirstDataRow();
  return header.map((name, i) => {
    const sample = String(first[i] == null ? '' : first[i]).replace(/\s+/g, ' ').trim();
    return {
      value: String(i),
      label: name || `第 ${i + 1} 列`,
      sub: `第 ${i + 1} 列${sample ? ` · 示例：${sample}` : ''}`,
    };
  });
}

function csvTypeValueActionLabel(value) {
  if (value === 'expense') return '算作支出';
  if (value === 'income') return '算作收入';
  if (value === 'ignore') return '不导入这些行';
  return '请选择';
}

function openCsvPickSheet(kind, rawValue) {
  if (!csvImportState) return;
  const m = csvImportState.mapping;
  const columns = csvPickColumns();
  let title = '';
  let sub = '';
  let selected = '';
  let sections = [];
  let pickerMode = 'list';
  let pickerKind = '';
  if (kind === 'date') {
    title = '选择日期列';
    sub = '先选择日期所在的列；如果日期识别不准，再确认下方格式';
    selected = m.date == null || m.date < 0 ? '' : `col:${m.date}`;
    const activeFormat = m.dateFormat || 'auto';
    sections = [
      {
        title: '上传文件中的日期列',
        options: columns.map((c) => ({ ...c, value: `col:${c.value}` })),
      },
      {
        title: '日期格式',
        options: [
          { value: 'fmt:auto', label: '自动识别', sub: '自动判断常见日期格式', selected: activeFormat === 'auto' },
          { value: 'fmt:ymd', label: '年-月-日', sub: '例如 2026-12-04', selected: activeFormat === 'ymd' },
          { value: 'fmt:mdy', label: '月/日/年', sub: '例如 12/04/2026', selected: activeFormat === 'mdy' },
          { value: 'fmt:dmy', label: '日/月/年', sub: '例如 04/12/2026', selected: activeFormat === 'dmy' },
        ],
      },
    ];
  } else if (kind === 'amount') {
    title = '选择金额列';
    sub = '选择上传文件中对应的列，表格里的示例会同步更新';
    selected = m.amount == null || m.amount < 0 ? '' : String(m.amount);
    sections = [{ title: '', options: columns }];
  } else if (kind === 'type') {
    title = '选择如何判断收支';
    sub = '可以用文件中的一列判断，也可以按金额正负或统一归类';
    selected = m.typeMode === 'column' && m.type >= 0 ? String(m.type) : m.typeMode;
    sections = [
      { title: '使用上传文件中的一列', options: columns },
      {
        title: '不使用收支列，按规则判断',
        options: [
          { value: 'sign', label: '按金额正负判断', sub: '负数算作支出，正数算作收入' },
          { value: 'expense', label: '全部算作支出', sub: '忽略文件中的收支信息' },
          { value: 'income', label: '全部算作收入', sub: '忽略文件中的收支信息' },
        ],
      },
    ];
  } else if (kind === 'category' || kind === 'remark') {
    title = kind === 'category' ? '选择分类列' : '选择备注列';
    sub = '如果不需要导入这一项，可以选择不导入';
    selected = m[kind] == null || m[kind] < 0 ? '' : String(m[kind]);
    sections = [{
      title: '',
      options: [
        {
          value: '',
          label: kind === 'category' ? '不导入分类' : '不导入备注',
          sub: kind === 'category' ? '所有记录统一归入“其他”' : '不导入任何备注',
        },
        ...columns,
      ],
    }];
  } else if (kind === 'categoryTarget') {
    const choice = (csvImportState.plan.categoryChoices || []).find((item) => item.key === rawValue);
    if (!choice) return;
    const override = csvImportState.mapping.categoryTargets
      && csvImportState.mapping.categoryTargets[choice.key];
    pickerMode = 'grid';
    pickerKind = choice.kind;
    title = `「${choice.sourceName}」导入后归到哪个分类？`;
    sub = choice.canCreate
      ? `点击已有分类进行合并；不合并则新建「${choice.defaultName}」`
      : '点击已有的同收支分类进行合并';
    const existing = topCatsOfKind(choice.kind).slice()
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    const options = [];
    if (choice.canCreate) {
      options.push({
        value: '__new__',
        label: '新建',
        icon: '＋',
        isAdd: true,
        selected: override ? override === '__new__' : choice.isNew,
      });
    }
    existing.forEach((cat) => {
      options.push({
        value: `existing:${cat.name}`,
        label: cat.name,
        icon: cat.icon || '📦',
        selected: override ? override === cat.name
          : (!choice.isNew && choice.targetName === cat.name),
      });
    });
    sections = [{ title: '', options }];
  } else if (kind === 'typeValue') {
    const item = (csvImportState.plan.typeValues || []).find((row) => row.value === rawValue);
    title = `「${rawValue}」应该怎么归类？`;
    sub = `上传文件的收支列里有 ${item ? item.count : 0} 条这样的文字，请选择如何处理`;
    selected = (m.typeValues && m.typeValues[rawValue]) || '';
    sections = [{
      title: '',
      options: [
        { value: 'expense', label: '算作支出', sub: '这些记录会进入支出统计' },
        { value: 'income', label: '算作收入', sub: '这些记录会进入收入统计' },
        { value: 'ignore', label: '不导入这些行', sub: '跳过使用这种收支文字的记录' },
      ],
    }];
  }
  csvPickState = { kind, rawValue: rawValue || '' };
  $('#csv-pick-title').textContent = title;
  $('#csv-pick-sub').textContent = sub;
  if (pickerMode === 'grid') {
    const options = sections[0] ? sections[0].options : [];
    $('#csv-pick-list').innerHTML = `<div class="csv-pick-category-grid">${options.map((option) => `
      <button type="button" class="csv-cat-pick${option.selected ? ' selected' : ''}${pickerKind === 'income' ? ' income' : ''}${option.isAdd ? ' add' : ''}"
        data-csv-pick-value="${escapeHtml(String(option.value))}">
        <span class="csv-cat-pick-icon">${escapeHtml(option.icon || '📦')}</span>
        <span class="csv-cat-pick-name">${escapeHtml(option.label)}</span>
        ${option.selected ? '<span class="csv-cat-pick-check" aria-hidden="true">✓</span>' : ''}
      </button>`).join('')}</div>`;
    $('#csv-pick-sheet').classList.remove('hidden');
    return;
  }
  $('#csv-pick-list').innerHTML = sections.map((section) => {
    const heading = section.title
      ? `<div class="csv-pick-section">${escapeHtml(section.title)}</div>` : '';
    const options = section.options.map((option) => {
      const isSelected = option.selected != null
        ? !!option.selected : String(option.value) === String(selected);
      return `
        <button type="button" class="csv-pick-option${isSelected ? ' selected' : ''}"
          data-csv-pick-value="${escapeHtml(String(option.value))}">
          <span class="csv-pick-option-main">
            <b>${escapeHtml(option.label)}</b>
            ${option.sub ? `<small>${escapeHtml(option.sub)}</small>` : ''}
          </span>
          ${isSelected ? '<span class="csv-pick-check" aria-hidden="true">✓</span>' : ''}
        </button>`;
    }).join('');
    return heading + options;
  }).join('');
  $('#csv-pick-sheet').classList.remove('hidden');
}

function closeCsvPickSheet() {
  csvPickState = null;
  $('#csv-pick-sheet').classList.add('hidden');
}

function applyCsvPickValue(kind, rawValue, value) {
  if (!csvImportState) return;
  const m = csvImportState.mapping;
  if (kind === 'date' && String(value).startsWith('fmt:')) {
    m.dateFormat = String(value).slice(4);
  } else if (kind === 'date' && String(value).startsWith('col:')) {
    m.date = Number(String(value).slice(4));
  } else if (kind === 'amount' || kind === 'category' || kind === 'remark') {
    m[kind] = value === '' ? null : Number(value);
  } else if (kind === 'type') {
    if (/^\d+$/.test(String(value))) {
      m.typeMode = 'column';
      m.type = Number(value);
    } else {
      m.typeMode = value;
      m.type = null;
    }
  } else if (kind === 'typeValue') {
    if (!m.typeValues) m.typeValues = {};
    if (value) m.typeValues[rawValue] = value;
    else delete m.typeValues[rawValue];
  } else if (kind === 'categoryTarget') {
    if (!m.categoryTargets) m.categoryTargets = {};
    if (value === '__new__') m.categoryTargets[rawValue] = '__new__';
    else if (String(value).startsWith('existing:')) {
      m.categoryTargets[rawValue] = String(value).slice(9);
    }
  }
  closeCsvPickSheet();
  refreshCsvImportPlan();
}

function refreshCsvImportPlan() {
  if (!csvImportState) return;
  const { parsed, mapping } = csvImportState;
  const targetBookId = csvImportState.bookId || state.currentBookId;
  csvImportState.plan = Core.buildCsvImportPlan({
    header: parsed.header,
    rows: parsed.rows,
    mapping,
    existingCategories: CATEGORIES,
    existingRecords: bookEntries(csvImportState.existingRecords, targetBookId),
    dataRowOffset: parsed.headerRowIndex + 2,
  });
  renderCsvImportModal();
}

function renderCsvImportModal() {
  if (!csvImportState) return;
  const { parsed, mapping, plan } = csvImportState;
  $('#csv-import-file-meta').textContent =
    `${csvImportState.fileName} · ${plan.totalRows} 行数据`;

  const firstRow = csvFirstDataRow();
  const sampleAt = (col) => {
    if (col == null || col < 0) return '—';
    const value = String(firstRow[col] == null ? '' : firstRow[col]).replace(/\s+/g, ' ').trim();
    return value || '（空）';
  };
  const mapButton = (kind, rawValue, label, { invalid = false, muted = false } = {}) => `
    <button type="button" class="csv-map-cell-btn${invalid ? ' invalid' : (muted ? ' muted' : '')}"
      data-csv-pick="${kind}"${rawValue === '' ? '' : ` data-csv-type-raw="${escapeHtml(rawValue)}"`}>
      <span class="csv-map-cell-text">${escapeHtml(label)}</span>
      <span class="csv-map-cell-chev" aria-hidden="true">›</span>
    </button>`;
  const typeSample = mapping.typeMode === 'column'
    ? sampleAt(mapping.type)
    : (mapping.typeMode === 'sign' ? '负数支出，正数收入'
      : (mapping.typeMode === 'income' ? '全部收入' : '全部支出'));
  const hasDate = mapping.date != null && mapping.date >= 0;
  const hasAmount = mapping.amount != null && mapping.amount >= 0;
  const hasType = mapping.typeMode === 'column' && mapping.type != null && mapping.type >= 0;
  const hasCategory = mapping.category != null && mapping.category >= 0;
  const hasRemark = mapping.remark != null && mapping.remark >= 0;
  const typeLabel = mapping.typeMode === 'column'
    ? (hasType ? csvColumnLabel(mapping.type) : '请选择')
    : csvTypeRuleLabel(mapping);
  const mappingRows = [
    {
      target: '日期 / 时间',
      button: mapButton('date', '', hasDate ? csvColumnLabel(mapping.date) : '请选择', { invalid: !hasDate }),
      sample: sampleAt(mapping.date),
    },
    {
      target: '金额',
      button: mapButton('amount', '', hasAmount ? csvColumnLabel(mapping.amount) : '请选择', { invalid: !hasAmount }),
      sample: sampleAt(mapping.amount),
    },
    {
      target: '收支',
      button: mapButton('type', '', typeLabel, { invalid: mapping.typeMode === 'column' && !hasType }),
      sample: typeSample,
    },
    {
      target: '分类',
      button: mapButton('category', '', hasCategory ? csvColumnLabel(mapping.category) : '不导入', { muted: !hasCategory }),
      sample: hasCategory ? sampleAt(mapping.category) : '—',
    },
    {
      target: '备注',
      button: mapButton('remark', '', hasRemark ? csvColumnLabel(mapping.remark) : '不导入', { muted: !hasRemark }),
      sample: hasRemark ? sampleAt(mapping.remark) : '—',
    },
  ];
  const pendingTypeValues = (plan.typeValues || []).filter((item) => !item.auto || !item.assignment);
  const typeValueSample = (rawValue) => {
    if (mapping.typeMode !== 'column' || !hasType) return '—';
    const row = (parsed.rows || []).find((item) => String(item[mapping.type] == null ? '' : item[mapping.type]).trim() === rawValue);
    if (!row) return '—';
    if (hasCategory) {
      const cat = String(row[mapping.category] == null ? '' : row[mapping.category]).trim();
      if (cat) return cat;
    }
    if (hasRemark) {
      const remark = String(row[mapping.remark] == null ? '' : row[mapping.remark]).trim();
      if (remark) return remark;
    }
    return '—';
  };
  const subRows = mapping.typeMode === 'column'
    ? pendingTypeValues.map((item) => `
        <tr class="csv-map-subrow">
          <td>收支值「${escapeHtml(item.value)}」</td>
          <td>${mapButton('typeValue', item.value, csvTypeValueActionLabel(item.assignment), {
            invalid: !item.assignment,
            muted: item.assignment === 'ignore',
          })}</td>
          <td>${escapeHtml(typeValueSample(item.value))}</td>
        </tr>`).join('')
    : '';
  $('#csv-mapping-hint').textContent = pendingTypeValues.length
    ? '点击中间一列可以直接修改；“收支值”子行需要选择如何归类'
    : '点击中间一列可以直接修改识别结果';
  $('#csv-import-recognized').innerHTML = `
    <table class="csv-map-table">
      <thead><tr><th>小可秒记字段</th><th>对应上传文件中的字段</th><th>示例</th></tr></thead>
      <tbody>
        ${mappingRows.map((row) => `
          <tr><td>${escapeHtml(row.target)}</td><td>${row.button}</td><td>${escapeHtml(row.sample)}</td></tr>`).join('')}
        ${subRows}
      </tbody>
    </table>`;
  const categoryChoices = plan.categoryChoices || [];
  $('#csv-import-categories').innerHTML = categoryChoices.length ? `
    <div class="csv-section-title csv-category-title">分类合并</div>
    <div class="csv-section-sub">默认同名沿用、没有就新建；点击右侧可以把上传分类合并到已有分类</div>
    <div class="csv-category-wrap">
      <table class="csv-map-table csv-category-table">
        <thead><tr><th>上传文件中的分类</th><th>条数</th><th>导入后归类</th></tr></thead>
        <tbody>${categoryChoices.map((item) => {
          let action = '';
          if (item.isNew) action = `新建「${item.targetName}」`;
          else if (item.merged) action = `合并到「${item.targetName}」`;
          else action = `使用「${item.targetName}」`;
          return `
            <tr>
              <td>${item.kind === 'income' ? '收入' : '支出'} · ${escapeHtml(item.sourceName)}</td>
              <td>${item.count}</td>
              <td>${mapButton('categoryTarget', item.key, action)}</td>
            </tr>`;
        }).join('')}</tbody>
      </table>
    </div>` : '';

  const chips = [
    `<span class="csv-import-chip">有效 ${plan.validCount} 条</span>`,
    `<span class="csv-import-chip">支出 ${plan.expenseCount}</span>`,
    `<span class="csv-import-chip">收入 ${plan.incomeCount}</span>`,
  ];
  if (plan.duplicateCount) chips.push(`<span class="csv-import-chip warn">重复跳过 ${plan.duplicateCount}</span>`);
  if (plan.invalidCount) chips.push(`<span class="csv-import-chip danger">无效 ${plan.invalidCount} 行</span>`);
  if (plan.ignoredCount) chips.push(`<span class="csv-import-chip">忽略 ${plan.ignoredCount} 条</span>`);
  const detail = [];
  if (plan.minDate && plan.maxDate) {
    detail.push(`时间：${fmtCsvDateTime(plan.minDate, false)} 至 ${fmtCsvDateTime(plan.maxDate, false)}`);
  }
  detail.push(`分类：复用 ${plan.reusedCategoryCount} 个 · 新增 ${plan.newCategories.length} 个`);
  if (plan.toInsert.length !== plan.validCount) {
    detail.push(`本次可导入 ${plan.toInsert.length} 条`);
  }
  const warnings = [...(plan.errors || [])];
  if (plan.unknownTypeValues && plan.unknownTypeValues.length) {
    warnings.push(`还有 ${plan.unknownTypeValues.length} 种收支文字没有指定，请在上方完成选择`);
  }
  if (!plan.errors.length && !plan.unknownTypeValues.length && !plan.validCount) {
    warnings.push('没有解析到有效记录，请检查字段映射和日期格式');
  }
  if (plan.validCount && !plan.toInsert.length) {
    warnings.push('这些记录已经全部导入过，无需重复导入');
  }
  if (plan.invalidSamples && plan.invalidSamples.length) {
    warnings.push('无效示例：' + plan.invalidSamples.slice(0, 3)
      .map((item) => `第 ${item.rowNumber} 行（${item.reason}）`).join('；'));
  }
  $('#csv-import-summary').innerHTML = `
    <div class="csv-import-metrics">${chips.join('')}</div>
    <div class="csv-import-detail">${detail.map(escapeHtml).join('<br>')}</div>
    ${warnings.length ? `<div class="csv-import-warning">${warnings.map(escapeHtml).join('<br>')}</div>` : ''}`;

  const confirm = $('#csv-import-confirm');
  confirm.disabled = !!csvImportState.busy || !plan.ready;
  confirm.textContent = csvImportState.busy ? '正在导入…' : '确认导入';
}

async function startCsvImport(file) {
  try {
    const text = await decodeCsvFileText(file);
    const parsed = Core.parseCsvText(text);
    if (parsed.header.length < 2) {
      showToast('没识别到 CSV 表头，请确认文件格式', 'error', { duration: 5000 });
      return;
    }
    if (!parsed.rows.length) {
      showToast('文件里没有可导入的数据行', 'info', { duration: 4000 });
      return;
    }
    const mapping = Core.guessCsvMapping(parsed.header, parsed.rows);
    const bookId = state.currentBookId;
    const existingRecords = bookEntries(await dbGetAll('records'), bookId);
    const plan = Core.buildCsvImportPlan({
      header: parsed.header,
      rows: parsed.rows,
      mapping,
      existingCategories: CATEGORIES,
      existingRecords,
      dataRowOffset: parsed.headerRowIndex + 2,
    });
    csvImportState = {
      fileName: file.name || '账单.csv',
      bookId,
      parsed,
      mapping,
      existingRecords,
      plan,
      busy: false,
    };
    renderCsvImportModal();
    $('#csv-import-modal').classList.remove('hidden');
  } catch (err) {
    console.error('CSV 读取失败', err);
    showToast('CSV 读取失败：' + errDetail(err), 'error', { duration: 5000 });
  }
}

function closeCsvImportModal(force) {
  if (!csvImportState || (csvImportState.busy && !force)) return;
  closeCsvPickSheet();
  $('#csv-import-modal').classList.add('hidden');
  csvImportState = null;
}

const CSV_CATEGORY_ICONS = {
  日用: '🧴',
  服饰: '👕',
  小宝: '👶',
  家庭: '👪',
  宠物: '🐾',
  美容: '💄',
  住房: '🏠',
  通讯: '📱',
  礼品: '🎁',
  学习: '📚',
  '红包（支出）': '🧧',
  妈妈还钱: '💸',
  香雪资助: '💰',
  创业: '💼',
  办公: '💻',
  运动: '🏃',
  购物退款: '🔁',
  闲鱼: '♻️',
  航哥: '👤',
  分红: '📈',
  礼金: '🧧',
  奖金: '🏆',
};

function csvCategoryIcon(name, kind) {
  if (CSV_CATEGORY_ICONS[name]) return CSV_CATEGORY_ICONS[name];
  const icons = suggestIconsForName(name);
  if (icons && icons.length) return icons[0];
  return kind === 'income' ? '📥' : '📦';
}

function buildCsvCategoryRows(newCategories, categories) {
  const out = [];
  ['expense', 'income'].forEach((kind) => {
    const list = (newCategories || []).filter((c) => c.kind === kind)
      .slice()
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    if (!list.length) return;
    const tops = (categories || []).filter((c) => c && !c.parent
      && (c.type || 'expense') === 'expense'
      && ((c.kind || 'expense') === kind))
      .sort((a, b) => (a.order || 0) - (b.order || 0));
    const fallbackNames = kind === 'income' ? ['其他收入', '其他'] : ['其他'];
    let fallbackAt = -1;
    fallbackNames.some((name) => {
      fallbackAt = tops.findIndex((c) => c.name === name);
      return fallbackAt >= 0;
    });
    const insertAt = fallbackAt >= 0 ? fallbackAt : tops.length;
    const lower = insertAt > 0 ? (Number(tops[insertAt - 1].order) || 0) : 0;
    const upperRaw = insertAt < tops.length ? Number(tops[insertAt].order) : NaN;
    const upper = Number.isFinite(upperRaw) && upperRaw > lower
      ? upperRaw : lower + list.length + 1;
    const step = (upper - lower) / (list.length + 1);
    list.forEach((item, i) => {
      out.push({
        name: item.name,
        icon: csvCategoryIcon(item.name, kind),
        keywords: [],
        order: lower + step * (i + 1),
        type: 'expense',
        kind,
      });
    });
  });
  return out;
}

function dbApplyCsvImport(records, categories) {
  return withDb((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(['records', 'categories'], 'readwrite');
    const recordStore = tx.objectStore('records');
    const categoryStore = tx.objectStore('categories');
    const recordIds = [];
    const categoryIds = [];
    const createdCategories = new Array((categories || []).length);
    (categories || []).forEach((cat, index) => {
      const req = categoryStore.add(cat);
      req.onsuccess = () => {
        categoryIds.push(req.result);
        createdCategories[index] = { id: req.result, name: cat.name, kind: cat.kind };
      };
    });
    (records || []).forEach((rec) => {
      const req = recordStore.add(rec);
      req.onsuccess = () => recordIds.push(req.result);
    });
    tx.oncomplete = () => {
      noteBackupMutation('records');
      resolve({ recordIds, categoryIds, createdCategories: createdCategories.filter(Boolean) });
    };
    tx.onerror = () => reject(tx.error || new Error('导入写入失败'));
    tx.onabort = () => reject(tx.error || new Error('导入已取消'));
  }));
}

function dbUndoCsvImport(result) {
  return withDb((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(['records', 'categories'], 'readwrite');
    const recordStore = tx.objectStore('records');
    const categoryStore = tx.objectStore('categories');
    ((result && result.recordIds) || []).forEach((id) => recordStore.delete(id));
    ((result && result.categoryIds) || []).forEach((id) => categoryStore.delete(id));
    tx.oncomplete = () => {
      noteBackupMutation('records');
      resolve();
    };
    tx.onerror = () => reject(tx.error || new Error('撤销导入失败'));
    tx.onabort = () => reject(tx.error || new Error('撤销导入被中断'));
  }));
}

const CSV_IMPORT_HISTORY_KEY = 'miaojia-csv-import-history-v1';
const CSV_IMPORT_HISTORY_MAX = 8;

function readCsvImportHistory() {
  const store = safeStorage();
  if (!store) return [];
  try {
    const list = JSON.parse(store.getItem(CSV_IMPORT_HISTORY_KEY) || '[]');
    return Array.isArray(list) ? list.filter((item) => item && item.id).map((item) => ({
      id: String(item.id),
      createdAt: Math.max(0, Number(item.createdAt) || 0),
      fileName: String(item.fileName || 'CSV 账单'),
      recordIds: Array.isArray(item.recordIds) ? item.recordIds : [],
      recordCount: Math.max(0, Number(item.recordCount) || (Array.isArray(item.recordIds) ? item.recordIds.length : 0)),
      addedCategories: Array.isArray(item.addedCategories) ? item.addedCategories : [],
      undone: !!item.undone,
    })) : [];
  } catch (err) {
    return [];
  }
}

function writeCsvImportHistory(list) {
  const store = safeStorage();
  if (!store) return;
  try {
    store.setItem(CSV_IMPORT_HISTORY_KEY, JSON.stringify((list || []).slice(0, CSV_IMPORT_HISTORY_MAX)));
  } catch (err) { /* 存储不可用时保持当前会话可用 */ }
}

function addCsvImportHistory(batch) {
  const list = readCsvImportHistory();
  list.unshift(batch);
  writeCsvImportHistory(list);
  syncCsvImportHistoryUI();
}

function updateCsvImportHistory(batchId, patch) {
  const list = readCsvImportHistory();
  const at = list.findIndex((item) => item.id === batchId);
  if (at >= 0) list[at] = { ...list[at], ...(patch || {}) };
  writeCsvImportHistory(list);
  syncCsvImportHistoryUI();
}

function syncCsvImportHistoryUI() {
  const el = $('#csv-history-summary');
  if (!el) return;
  const list = readCsvImportHistory();
  const latest = list.find((item) => !item.undone);
  if (latest) {
    const d = new Date(latest.createdAt || Date.now());
    el.textContent = `${latest.recordCount} 条 · ${d.getMonth() + 1}月${d.getDate()}日`;
  } else if (list.length) {
    el.textContent = '已全部回退';
  } else {
    el.textContent = '暂无记录';
  }
}

function dbDeleteCsvBatchIds(recordIds, categoryIds) {
  return withDb((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(['records', 'categories'], 'readwrite');
    const recordStore = tx.objectStore('records');
    const categoryStore = tx.objectStore('categories');
    (recordIds || []).forEach((id) => recordStore.delete(id));
    (categoryIds || []).forEach((id) => categoryStore.delete(id));
    tx.oncomplete = () => {
      noteBackupMutation('records');
      resolve();
    };
    tx.onerror = () => reject(tx.error || new Error('回退导入失败'));
    tx.onabort = () => reject(tx.error || new Error('回退导入被中断'));
  }));
}

function dbRestoreCsvBatchSnapshot(snapshot) {
  return withDb((d) => new Promise((resolve, reject) => {
    const tx = d.transaction(['records', 'categories'], 'readwrite');
    const recordStore = tx.objectStore('records');
    const categoryStore = tx.objectStore('categories');
    ((snapshot && snapshot.categories) || []).forEach((cat) => categoryStore.add(cat));
    ((snapshot && snapshot.records) || []).forEach((rec) => recordStore.add(rec));
    tx.oncomplete = () => {
      noteBackupMutation('records');
      resolve();
    };
    tx.onerror = () => reject(tx.error || new Error('撤销回退失败'));
    tx.onabort = () => reject(tx.error || new Error('撤销回退被中断'));
  }));
}

async function prepareCsvBatchRollback(batch) {
  const ids = new Set(batch.recordIds || []);
  const allRecords = await dbGetAll('records');
  const records = allRecords.filter((row) => ids.has(row.id));
  const remaining = allRecords.filter((row) => !ids.has(row.id));
  const allCats = await dbGetAll('categories');
  const addedIds = new Set((batch.addedCategories || []).map((cat) => cat.id));
  const categories = allCats.filter((cat) => addedIds.has(cat.id)
    && !remaining.some((row) => row.category === cat.name
      && (row.kind || 'expense') === (cat.kind || 'expense')));
  return { records, categories };
}

function renderCsvHistorySheet() {
  const box = $('#csv-history-list');
  if (!box) return;
  const list = readCsvImportHistory();
  box.innerHTML = list.length ? list.map((item) => {
    const d = new Date(item.createdAt || Date.now());
    const p = (n) => String(n).padStart(2, '0');
    const when = `${d.getMonth() + 1}月${d.getDate()}日 ${p(d.getHours())}:${p(d.getMinutes())}`;
    const newCats = (item.addedCategories || []).length;
    return `
      <div class="csv-history-item${item.undone ? ' undone' : ''}">
        <div class="csv-history-main">
          <b>${escapeHtml(item.fileName)}</b>
          <small>${when} · 导入 ${item.recordCount} 条${newCats ? ` · 新增 ${newCats} 个分类` : ''}${item.undone ? ' · 已回退' : ''}</small>
        </div>
        <button type="button" class="mini-btn" data-csv-history-rollback="${escapeHtml(item.id)}"
          ${item.undone ? 'disabled' : ''}>${item.undone ? '已回退' : '回退'}</button>
      </div>`;
  }).join('') : '<div class="csv-history-empty">还没有可回退的 CSV 导入记录</div>';
}

function openCsvHistorySheet() {
  renderCsvHistorySheet();
  $('#csv-history-sheet').classList.remove('hidden');
}

function closeCsvHistorySheet() {
  $('#csv-history-sheet').classList.add('hidden');
}

async function rollbackCsvHistoryBatch(batchId) {
  const batch = readCsvImportHistory().find((item) => item.id === batchId);
  if (!batch || batch.undone) return;
  const snapshot = await prepareCsvBatchRollback(batch);
  closeCsvHistorySheet();
  if (!snapshot.records.length && !snapshot.categories.length) {
    showToast('这次导入的数据已经不在当前记录里', 'info', { duration: 4500 });
    return;
  }
  const yes = await appConfirm({
    title: '回退这次导入？',
    message: `将删除这次导入的 ${snapshot.records.length} 条记录`
      + `${snapshot.categories.length ? `和 ${snapshot.categories.length} 个新增分类` : ''}。\n`
      + '其他手动添加的记录不会受影响。回退后 6 秒内可以撤销。',
    confirmText: '回退',
    danger: true,
  });
  if (!yes) return;
  try {
    await dbDeleteCsvBatchIds(snapshot.records.map((row) => row.id), snapshot.categories.map((cat) => cat.id));
    updateCsvImportHistory(batch.id, { undone: true });
    await refreshAfterCsvImport();
    showUndo(`已回退 ${snapshot.records.length} 条导入记录`, async () => {
      await dbRestoreCsvBatchSnapshot(snapshot);
      updateCsvImportHistory(batch.id, { undone: false });
      await refreshAfterCsvImport();
    }, { duration: 6000 });
  } catch (err) {
    console.error('回退导入失败', err);
    showToast('回退失败：' + errDetail(err), 'error', { duration: 6000 });
  }
}

async function startLegacyCsvRollback(file) {
  try {
    const text = await decodeCsvFileText(file);
    const parsed = Core.parseCsvText(text);
    if (parsed.header.length < 2 || !parsed.rows.length) {
      showToast('这个文件没有可用的 CSV 数据', 'warning', { duration: 4500 });
      return;
    }
    const mapping = Core.guessCsvMapping(parsed.header, parsed.rows);
    const categories = await dbGetAll('categories');
    const plan = Core.buildCsvImportPlan({
      header: parsed.header,
      rows: parsed.rows,
      mapping,
      existingCategories: categories,
      existingRecords: [],
      dataRowOffset: parsed.headerRowIndex + 2,
    });
    if (!plan.records.length) {
      showToast('没有从文件中解析出可匹配的记录', 'warning', { duration: 5000 });
      return;
    }
    const allRecords = bookEntries(await dbGetAll('records'), state.currentBookId);
    const buckets = new Map();
    allRecords.forEach((record) => {
      const fp = Core.csvRecordFingerprint(record);
      if (!buckets.has(fp)) buckets.set(fp, []);
      buckets.get(fp).push(record);
    });
    const matched = [];
    let missing = 0;
    plan.records.forEach((record) => {
      const queue = buckets.get(Core.csvRecordFingerprint(record));
      if (queue && queue.length) matched.push(queue.shift());
      else missing += 1;
    });
    if (!matched.length) {
      showToast('当前数据里没有找到与原文件完全一致的记录', 'info', { duration: 5000 });
      return;
    }
    const matchedIds = new Set(matched.map((row) => row.id));
    const remaining = allRecords.filter((row) => !matchedIds.has(row.id));
    const fileCategories = new Set(plan.records.map((record) => record.category));
    const likelyNewCats = categories.filter((cat) => cat && !cat.parent
      && fileCategories.has(cat.name)
      && Number.isFinite(Number(cat.order)) && !Number.isInteger(Number(cat.order))
      && !remaining.some((row) => row.category === cat.name));
    const yes = await appConfirm({
      title: '回退旧版导入？',
      message: `在原文件中匹配到 ${matched.length} 条当前记录`
        + `${missing ? `（另有 ${missing} 条未匹配到）` : ''}`
        + `${likelyNewCats.length ? `，以及 ${likelyNewCats.length} 个疑似导入时新建的空分类` : ''}。\n\n`
        + '回退会删除匹配到的记录；如果有原本就相同的记录，也会一起选中。完成后 6 秒内可撤销。',
      confirmText: '回退',
      danger: true,
    });
    if (!yes) return;
    const snapshot = { records: matched, categories: likelyNewCats };
    await dbDeleteCsvBatchIds(matched.map((row) => row.id), likelyNewCats.map((cat) => cat.id));
    await refreshAfterCsvImport();
    showUndo(`已回退旧版导入 ${matched.length} 条`, async () => {
      await dbRestoreCsvBatchSnapshot(snapshot);
      await refreshAfterCsvImport();
    }, { duration: 6000 });
  } catch (err) {
    console.error('旧版导入回退失败', err);
    showToast('旧版导入回退失败：' + errDetail(err), 'error', { duration: 6000 });
  }
}

async function refreshAfterCsvImport() {
  await renderMine();
  await renderDetail();
  if ($('#page-stats').classList.contains('active')) await renderStats();
}

async function confirmCsvImport() {
  if (!csvImportState || csvImportState.busy) return;
  const st = csvImportState;
  const targetBookId = st.bookId || state.currentBookId;
  const existingRecords = bookEntries(await dbGetAll('records'), targetBookId);
  const categories = await dbGetAll('categories');
  const plan = Core.buildCsvImportPlan({
    header: st.parsed.header,
    rows: st.parsed.rows,
    mapping: st.mapping,
    existingCategories: categories,
    existingRecords,
    dataRowOffset: st.parsed.headerRowIndex + 2,
  });
  st.plan = plan;
  if (!plan.ready) {
    renderCsvImportModal();
    return;
  }
  st.busy = true;
  renderCsvImportModal();
  let result;
  try {
    const categoryRows = buildCsvCategoryRows(plan.newCategories, categories);
    const rowsToInsert = plan.toInsert.map((row) => ({
      ...row,
      bookId: Core.normalizeBookId(targetBookId),
    }));
    result = await dbApplyCsvImport(rowsToInsert, categoryRows);
  } catch (err) {
    console.error('CSV 导入失败', err);
    st.busy = false;
    renderCsvImportModal();
    showToast('导入失败：' + errDetail(err), 'error', { duration: 6000 });
    return;
  }
  st.busy = false;
  const historyBatch = {
    id: `csv-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    createdAt: Date.now(),
    fileName: st.fileName,
    recordIds: result.recordIds || [],
    recordCount: plan.insertCount,
    addedCategories: result.createdCategories || [],
    undone: false,
  };
  addCsvImportHistory(historyBatch);
  closeCsvImportModal(true);
  try {
    await refreshAfterCsvImport();
  } catch (err) {
    console.error('CSV 导入后刷新失败', err);
    showToast('数据已导入，但页面刷新失败，请刷新页面', 'warning', { duration: 5000 });
  }
  const parts = [`已导入 ${plan.insertCount} 条`];
  if (plan.newCategories.length) parts.push(`新增 ${plan.newCategories.length} 个分类`);
  if (plan.duplicateCount) parts.push(`跳过 ${plan.duplicateCount} 条重复`);
  showUndo(parts.join('，'), async () => {
    await dbUndoCsvImport(result);
    updateCsvImportHistory(historyBatch.id, { undone: true });
    await refreshAfterCsvImport();
  }, { duration: 6000 });
}

async function renderMine() {
  const [billsAll, notesAll] = await Promise.all([
    dbGetAll('records'), dbGetAll('notes'),
  ]);
  updateBookBalances(billsAll);
  const bills = bookEntries(billsAll, state.currentBookId);
  const notes = notesAll;
  updateMineCounts(bills.length, notes.length);
  const verEl = $('#mine-version');
  if (verEl) verEl.textContent = BUILD_VERSION;
  await renderCategories({ bills, notes }); // 这里会先把分类读进来，再算数量
  $('#mine-cat-summary').textContent =
    `支出 ${topCatsOfKind('expense').length} · 收入 ${topCatsOfKind('income').length} · 顺手记 ${topCatsOfType('note').length}`;
  syncBackupSafetyUI(billsAll, notesAll);
  syncBudgetMineSummary(await getMonthlyBudget(state.currentBookId));
  if (!BOOKS.length) await loadBooks();
  else syncBookSelectors();
  syncCsvImportHistoryUI();
}

// 分类管理在本页展开 / 收起（不做二级页，省得还要从左上角返回）
function setCatsOpen(open) {
  $('#mine-cats-body').classList.toggle('hidden', !open);
  $('#cats-chev').classList.toggle('collapsed', !open);
  prefs.setValue('mine-cats-open', open ? '1' : '0');
}

function isCatsOpen() {
  return prefs.getValue('mine-cats-open', '1') === '1';
}

/* ---------- 10. 启动 ---------- */
/* 这两件事跟数据库没关系，**不要放进 init 里**：
 * 放在 init 里的话，要等 await openDB()，万一数据库那边慢或卡住，
 * Service Worker 就一直没注册上（这个坑真踩到了——无头 Chrome 里跑出来 SW 根本没注册）。
 * 键盘处理同理，越早越好。
 *
 * 但**顶层代码绝不能有能力搞死整个应用**：任何未捕获的异常都会让整个脚本停止执行，
 * 后面的 init 就不会跑，页面一片空白（"看起来像数据全丢了"）。
 * 所以这里包一层 try/catch——顶多是不注册 SW / 不处理键盘，不该拖垮应用。 */
try { setupKeyboardHandling(); } catch (err) { console.warn('键盘处理初始化失败（不影响使用）', err); }
try { registerServiceWorker(); } catch (err) { console.warn('Service Worker 初始化失败（不影响使用）', err); }

(async function init() {
  try {
    bootStep('init 开始');
    markBootTiming('init-start');
    await openDB();
    markBootTiming('db-open');

    // 体检：这个来源下一个字都没有的话，明确说出来。
    // 否则页面看着就是"空的"，分不清是"数据丢了"还是"本来就打开的是另一份"。
    const [billCount, noteCount, catCount] = await Promise.all([
      dbCount('records'), dbCount('notes'), dbCount('categories'),
    ]);
    markBootTiming('empty-check');
    if (!billCount && !noteCount && !catCount) {
      showInfo('这个浏览器里还没有任何记录 —— 说明这份数据是空的。'
        + '如果你之前在别的地方记过账（比如手机上的那个地址、或者另一个浏览器），'
        + '那边的数据不会出现在这里。');
    }

    // 账本与分类互不依赖，并行读取；分类必须在 foldPending 前就绪。
    await Promise.all([loadBooks(), loadCategories()]);
    markBootTiming('catalog-ready');

    // 老数据里的「待分类」并进记账（只搬一次，见 foldPendingIntoRecords 的说明）
    await foldPendingIntoRecords();
    markBootTiming('pending-folded');

    // 记录页页头需要当前账本余额；只读一次 records，顺手记和明细 DOM 都不在首屏处理。
    const startupBills = await dbGetAll('records');
    updateBookBalances(startupBills);
    markBootTiming('balance-ready');

    // 账本切换、管理与选择弹层
    document.querySelectorAll('[data-book-picker]').forEach((btn) => {
      btn.addEventListener('click', () => openBookSheet('global'));
    });
    document.querySelectorAll('[data-edit-book-open]').forEach((btn) => {
      btn.addEventListener('click', () => openBookSheet('edit'));
    });
    $('#book-sheet-list').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-book-pick-id]');
      if (btn) chooseBookFromSheet(btn.dataset.bookPickId);
    });
    $('#book-sheet-add').addEventListener('click', () => openBookModal(null, state.bookPickerContext));
    $('#book-sheet-manage').addEventListener('click', () => {
      closeBookSheet();
      switchTab('page-mine');
      requestAnimationFrame(() => {
        const target = $('#mine-books-title');
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });
    $('#book-sheet-close').addEventListener('click', closeBookSheet);
    $('#book-sheet').addEventListener('click', (e) => {
      if (e.target === $('#book-sheet')) closeBookSheet();
    });
    $('#add-book-btn').addEventListener('click', () => openBookModal(null, 'mine'));
    $('#book-modal-cancel').addEventListener('click', closeBookModal);
    $('#book-modal-confirm').addEventListener('click', saveBookFromModal);
    $('#book-name-input').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      saveBookFromModal();
    });
    $('#book-modal').addEventListener('click', (e) => {
      if (e.target === $('#book-modal')) closeBookModal();
    });
    $('#book-manage-list').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-book-action]');
      if (!btn) return;
      const action = btn.dataset.bookAction;
      const bookId = btn.dataset.bookId;
      if (action === 'select') await setCurrentBook(bookId);
      else if (action === 'rename') openBookModal(bookId, 'mine');
      else if (action === 'delete') await requestDeleteBook(bookId);
    });
    $('#book-move-targets').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-book-move-target]');
      if (!btn || !bookDeleteDraft) return;
      bookDeleteDraft.targetId = btn.dataset.bookMoveTarget;
      renderBookMoveTargets();
    });
    $('#book-move-cancel').addEventListener('click', closeBookMoveModal);
    $('#book-move-confirm').addEventListener('click', confirmDeleteBookWithMove);
    $('#book-move-modal').addEventListener('click', (e) => {
      if (e.target === $('#book-move-modal')) closeBookMoveModal();
    });

    // 绑定分类管理弹窗按钮
    $('#cat-modal-cancel').addEventListener('click', closeCategoryModal);
    $('#cat-modal-confirm').addEventListener('click', handleSaveCategory);
    $('#cat-password-toggle').addEventListener('click', () => {
      state.editingCatPassword = !state.editingCatPassword;
      syncCatPasswordToggle();
    });
    // 手动输入图标时，同步网格里的选中态
    $('#cat-icon-input').addEventListener('input', (e) => syncIconHighlight(e.target.value.trim()));
    // 添加/编辑/删除分类由 #page-mine 上的事件委托处理，这里不再重复绑定

    // 绑定记账编辑弹窗按钮
    $('#record-modal-cancel').addEventListener('click', closeRecordModal);
    $('#record-modal-confirm').addEventListener('click', handleSaveRecord);
    $('#edit-record-date-open').addEventListener('click', openEditDateSheet);

    // 绑定顺手记编辑弹窗按钮
    $('#note-edit-add').addEventListener('click', () => {
      if (!state.ckDraft) state.ckDraft = [];
      state.ckDraft.push({ text: '', done: false });
      renderModalChecklist();
      const inputs = $('#note-edit-items').querySelectorAll('.ck-text');
      if (inputs[inputs.length - 1]) inputs[inputs.length - 1].focus();
    });
    $('#note-modal-cancel').addEventListener('click', closeNoteModal);
    $('#note-modal-confirm').addEventListener('click', handleSaveNote);
    $('#edit-note-date-open').addEventListener('click', openEditDateSheet);
    bindSecretToggle('#password-edit-value', '#password-edit-toggle');
    $('#password-modal-cancel').addEventListener('click', closePasswordModal);
    $('#password-modal-confirm').addEventListener('click', handleSavePassword);
    $('#edit-password-date-open').addEventListener('click', openEditDateSheet);

    // 「我的」页：一键清掉折叠记忆
    $('#expand-all-btn').addEventListener('click', () => {
      expandAllGroups();
      // 纯显示状态，没有"撤销"可言，所以只借用提示条报个话
      showUndo('已把全部分组展开', null, { noUndo: true });
    });

    // 「我的」页：分类管理在本页展开 / 收起，展开状态跟着记住
    setCatsOpen(isCatsOpen());
    $('#cats-toggle').addEventListener('click', () => {
      setCatsOpen($('#mine-cats-body').classList.contains('hidden'));
    });

    // 「我的」页：数据备份
    $('#budget-settings-btn').addEventListener('click', () => {
      openBudgetModal().catch((err) => showToast('预算设置打开失败：' + errDetail(err), 'error', { duration: 5000 }));
    });
    $('#budget-modal-cancel').addEventListener('click', closeBudgetModal);
    $('#budget-modal-confirm').addEventListener('click', saveBudgetSettings);
    $('#budget-modal').addEventListener('click', (e) => {
      if (e.target === $('#budget-modal')) closeBudgetModal();
    });
    $('#budget-total-input').addEventListener('input', updateBudgetSumHint);
    $('#budget-cat-inputs').addEventListener('input', updateBudgetSumHint);
    $('#budget-reminder-toggle').addEventListener('click', () => {
      if (!budgetDraft) return;
      budgetDraft.reminder.enabled = !budgetDraft.reminder.enabled;
      syncBudgetReminderEditor();
    });
    $('#budget-node-add-btn').addEventListener('click', addBudgetNodeFromInput);
    $('#budget-node-input').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      addBudgetNodeFromInput();
    });
    $('#export-btn').addEventListener('click', exportBackup);
    $('#export-csv-btn').addEventListener('click', exportCsv);
    $('#import-btn').addEventListener('click', () => $('#import-file').click());
    $('#import-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = ''; // 同一个文件连选两次也要能触发
      if (!file) return;
      const name = String(file.name || '').toLowerCase();
      const mime = String(file.type || '').toLowerCase();
      if (name.endsWith('.json') || mime === 'application/json') await importBackup(file);
      else if (name.endsWith('.csv') || mime.includes('csv')) await startCsvImport(file);
      else showToast('请选择备份 .json 或其他 App 的 .csv 文件', 'warning', { duration: 4500 });
    });
    $('#csv-pick-list').addEventListener('click', (e) => {
      const button = e.target.closest('[data-csv-pick-value]');
      if (!button || !csvPickState) return;
      applyCsvPickValue(csvPickState.kind, csvPickState.rawValue, button.dataset.csvPickValue || '');
    });
    $('#csv-pick-close').addEventListener('click', closeCsvPickSheet);
    $('#csv-pick-sheet').addEventListener('click', (e) => {
      if (e.target === $('#csv-pick-sheet')) closeCsvPickSheet();
    });
    $('#csv-import-cancel').addEventListener('click', () => closeCsvImportModal());
    $('#csv-import-confirm').addEventListener('click', confirmCsvImport);
    $('#csv-import-modal').addEventListener('click', (e) => {
      const button = e.target.closest('[data-csv-pick]');
      if (button && csvImportState) {
        openCsvPickSheet(button.dataset.csvPick, button.dataset.csvTypeRaw || '');
        return;
      }
      if (e.target === $('#csv-import-modal')) closeCsvImportModal();
    });
    $('#csv-history-btn').addEventListener('click', openCsvHistorySheet);
    $('#csv-history-close').addEventListener('click', closeCsvHistorySheet);
    $('#csv-history-sheet').addEventListener('click', (e) => {
      if (e.target === $('#csv-history-sheet')) closeCsvHistorySheet();
    });
    $('#csv-history-list').addEventListener('click', (e) => {
      const button = e.target.closest('[data-csv-history-rollback]');
      if (!button) return;
      rollbackCsvHistoryBatch(button.dataset.csvHistoryRollback)
        .catch((err) => showToast('回退失败：' + errDetail(err), 'error', { duration: 6000 }));
    });
    $('#csv-legacy-rollback-btn').addEventListener('click', () => {
      closeCsvHistorySheet();
      $('#csv-rollback-file').click();
    });
    $('#csv-rollback-file').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (file) await startLegacyCsvRollback(file);
    });

    // 「我的」页：提醒
    $('#notify-btn').addEventListener('click', toggleSystemNotifications);
    $('#test-remind-btn').addEventListener('click', scheduleTestReminder);
    syncNotifyState();
    syncTestReminderState();

    // 冷启动固定进入「记录 → 支出」，不沿用上次离开的页面或记录子分类。
    state.recordGroup = 'expense';
    renderTagRows(); // 记录页的快捷分类标签
    markBootTiming('record-ready');
    const verEl = $('#mine-version');
    if (verEl) verEl.textContent = BUILD_VERSION;
    returnToRecordExpense();

    // 点弹窗遮罩关闭
    document.querySelectorAll('.modal').forEach((m) => {
      if (m.id === 'csv-import-modal' || m.id === 'book-modal' || m.id === 'book-move-modal') return;
      m.addEventListener('click', (e) => {
        if (e.target === m) {
          m.classList.add('hidden');
          state.editingCatId = null;
          state.editingRecordId = null;
          state.editingRecordCategory = null;
          state.editingStore = null;
          state.editingNoteId = null;
          state.editingNoteCategory = null;
        }
      });
    });

    // 让类型 / 筛选入口显示成本机记住的那套
    syncSortButtons();
    syncTypeButtons();
    syncDetailFilterLabel();
    syncFilterSheet();
    backupTrackingReady = true;
    ensurePersistentStorage().catch(() => {});
    scheduleBackupReminderCheck(3200);
    clearTimeout(window.__mjBootSlowTimer);
    // 只留 140ms 防闪屏；以前固定等 650ms，会把已经初始化完的应用白白拖慢半秒。
    const minSplashMs = 140;
    const elapsed = performance.now() - (Number(window.__mjBootStartedAt) || performance.now());
    setTimeout(() => {
      const ready = () => {
        document.documentElement.classList.add('app-ready');
        markBootTiming('app-ready');
        // 提醒Watcher会读取笔记；等首屏真正可见后再开始，避免和启动抢 IndexedDB。
        setTimeout(startReminderWatcher, 700);
      };
      if (typeof window.requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(ready));
      } else {
        ready();
      }
    }, Math.max(0, minSplashMs - elapsed));
  } catch (err) {
    console.error('初始化失败', err);
    clearTimeout(window.__mjBootSlowTimer);
    document.documentElement.classList.add('boot-error');
    showFatal('初始化失败 —— 请把这段发给我：\n' + errDetail(err)
      + '\n（数据不一定丢，同目录下的 diag.html 能看到原始数据还在不在）');
  }
})();

// 把失败原因直接写在页面顶部，别只弹个 alert 就留一片空白
// 注意：**追加**而不是覆盖。之前是覆盖，结果用户截到的只是最后一条错误，
// 真正卡住的第一次失败被冲掉了，白折腾好几轮。
function showFatal(msg) {
  const el = $('#fatal-tip');
  if (!el) return;
  const line = String(msg);
  if (el.textContent.indexOf(line) >= 0) return; // 同一条不重复堆
  el.textContent = el.textContent ? (el.textContent + '\n\n' + line) : line;
  if (bootSteps.length) el.textContent += '\n启动：' + bootSteps.join(' → ');
  el.classList.remove('info');
  el.classList.remove('hidden');
}

// 报错时把「出错的那一行」也带上：没有这个就只能靠猜是哪一句炸的
function errDetail(err) {
  if (!err) return '未知错误';
  const parts = [String(err.message || err)];
  const stack = String(err.stack || '');
  // 只取前两帧，够定位就行
  const frames = stack.split('\n').slice(1, 3).map((s) => s.trim());
  if (frames.length) parts.push(frames.join('  ←  '));
  return parts.join('\n');
}

// 只是提示（不是报错）
function showInfo(msg) {
  const el = $('#fatal-tip');
  if (!el) return;
  if (el.textContent) return; // 已经有错误信息了就别拿提示盖掉
  el.textContent = msg;
  el.classList.add('info');
  el.classList.remove('hidden');
  setTimeout(hideInfo, 6000);
}

// 只是"空数据"提示 → 自动消失；真正的报错（没有 info 类）绝不动
function hideInfo() {
  const el = $('#fatal-tip');
  if (!el || !el.classList.contains('info')) return;
  el.classList.add('hidden');
  el.textContent = '';
}
