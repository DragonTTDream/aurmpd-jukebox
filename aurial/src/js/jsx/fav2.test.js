#!/usr/bin/env node
/*
 * 需求④ 自查脚本：favStore 多收藏夹请求形状 / 文件夹操作（node 21+ 有 fetch，本脚本自行 mock）。
 *     node src/js/jsx/fav2.test.js
 * 末行 `FAV2-TEST passed=<N> failed=0`。
 */

var store = require('./favStore');

var passed = 0;
var failed = 0;
function step(name, cond, detail) {
	if (cond) { passed++; console.log('ok ' + name); }
	else { failed++; console.log('FAIL ' + name + (detail ? ': ' + detail : '')); }
}

var calls = [];
var currentDoc = null;

global.fetch = function (url, opts) {
	var body = null;
	if (opts && opts.body) {
		try { body = JSON.parse(opts.body); } catch (e) { body = null; }
	}
	calls.push({ url: String(url), method: (opts && opts.method) || 'GET', body: body });
	return Promise.resolve({
		ok: true,
		status: 200,
		json: function () { return Promise.resolve(currentDoc); }
	});
};

function defaultFolder(items) {
	return { id: 'default', name: '默认收藏夹', items: items || [] };
}
function doc(folders) {
	var out = { version: 2, status: 1, folders: folders };
	out.items = (folders[0] && folders[0].items) || [];
	return out;
}
function lastCall() { return calls[calls.length - 1]; }

async function main() {
	/* 1. GET v2 folders 文档 */
	currentDoc = doc([
		defaultFolder([{ id: 'kuwo:1:A', name: 'A', artist: 'x', album: '', duration: 1, rid: '1', source: 'kuwo' }]),
		{ id: 'f1', name: '开车', items: [{ id: 'wy:2:B', name: 'B', artist: 'y', album: '', duration: 2, rid: '2', source: 'wy' }] }
	]);
	await store.loadFavorites();
	var fs1 = store.getFolders();
	step('load-v2-folders',
		fs1.length === 2 && fs1[0].id === 'default' && fs1[1].id === 'f1' && fs1[1].name === '开车' &&
		fs1[1].items.length === 1 && store.getFavorites().length === 1 &&
		lastCall().method === 'GET' && lastCall().url === '/api/favorites',
		JSON.stringify(fs1));

	/* 2. 旧 {items:[...]} 响应迁移进默认夹 */
	currentDoc = { items: [{ id: 'wy:9:B', name: 'B', artist: 'y', album: '', duration: 2, rid: '9', source: 'wy' }] };
	await store.loadFavorites();
	var fs2 = store.getFolders();
	step('load-legacy-migrates-default',
		fs2.length === 1 && fs2[0].id === 'default' && fs2[0].items.length === 1 &&
		store.getFavorites().length === 1 && store.getFolderItems('default').length === 1,
		JSON.stringify(fs2));

	/* 3. add：批量行动作 + normalized item 形状 */
	currentDoc = doc([
		defaultFolder([]),
		{ id: 'f2', name: '通勤', items: [
			{ id: 'kg:h1:C', name: 'C', artist: 'z', album: '', duration: 3, rid: 'h1', source: 'kg' },
			{ id: 'kg:h2:D', name: 'D', artist: 'z', album: '', duration: 3, rid: 'h2', source: 'kg' }
		] }
	]);
	var okAdd = await store.addFavorites([
		{ source: 'kg', uid: 'h1', name: 'C', artist: 'z' },
		{ source: 'kg', uid: 'h2', name: 'D', artist: 'z' }
	], 'f2');
	var cAdd = lastCall();
	step('add-favorites-post-shape',
		okAdd === true && cAdd.method === 'POST' && cAdd.url === '/api/favorites' &&
		cAdd.body && cAdd.body.action === 'add' && cAdd.body.folder === 'f2' &&
		cAdd.body.items instanceof Array && cAdd.body.items.length === 2 &&
		cAdd.body.items[0].id === 'kg:h1:C' && cAdd.body.items[0].rid === 'h1' &&
		cAdd.body.items[1].source === 'kg' && store.getFolders().length === 2 &&
		store.getFolders()[1].items.length === 2,
		JSON.stringify(cAdd));

	/* 4. remove：folder + ids */
	currentDoc = doc([defaultFolder([]), { id: 'f2', name: '通勤', items: [] }]);
	var okRem = await store.removeFavorites('f2', ['kg:h1:C']);
	var cRem = lastCall();
	step('remove-favorites-post-shape',
		okRem === true && cRem.body && cRem.body.action === 'remove' && cRem.body.folder === 'f2' &&
		cRem.body.ids instanceof Array && cRem.body.ids[0] === 'kg:h1:C',
		JSON.stringify(cRem));

	/* 5. createFolder：返回服务端 folder（含重名后缀后的真实名） */
	currentDoc = doc([defaultFolder([]), { id: 'f1', name: '新夹', items: [] }]);
	currentDoc.folder = { id: 'f1', name: '新夹' };
	var created = await store.createFolder('新夹');
	var cCreate = lastCall();
	step('create-folder-post-shape',
		cCreate.body && cCreate.body.action === 'createFolder' && cCreate.body.name === '新夹' &&
		created && created.id === 'f1' && created.name === '新夹' && store.getFolders().length === 2,
		JSON.stringify(cCreate));

	/* 6. renameFolder */
	currentDoc = doc([defaultFolder([]), { id: 'f1', name: '重命名后', items: [] }]);
	var okRename = await store.renameFolder('f1', '重命名后');
	var cRename = lastCall();
	step('rename-folder-post-shape',
		okRename === true && cRename.body && cRename.body.action === 'renameFolder' &&
		cRename.body.folder === 'f1' && cRename.body.name === '重命名后' &&
		store.getFolders()[1].name === '重命名后',
		JSON.stringify(cRename));

	/* 7. deleteFolder */
	currentDoc = doc([defaultFolder([])]);
	var okDel = await store.deleteFolder('f1');
	var cDel = lastCall();
	step('delete-folder-post-shape',
		okDel === true && cDel.body && cDel.body.action === 'deleteFolder' && cDel.body.folder === 'f1' &&
		store.getFolders().length === 1,
		JSON.stringify(cDel));

	/* 8. 旧 toggleFavorite 语义：默认夹无则 add、有则 remove */
	currentDoc = doc([defaultFolder([])]);
	var fav = { source: 'kuwo', rid: '55', name: 'Fav' };
	var okT1 = await store.toggleFavorite(fav);
	var cT1 = lastCall();
	currentDoc = doc([defaultFolder([{ id: 'kuwo:55:Fav', name: 'Fav', artist: '', album: '', duration: 0, rid: '55', source: 'kuwo' }])]);
	await store.loadFavorites();
	var isFav = store.isFavorite(fav) && store.isFavorite(fav, '默认收藏夹');
	currentDoc = doc([defaultFolder([])]);
	var okT2 = await store.toggleFavorite(fav);
	var cT2 = lastCall();
	step('toggle-favorite-add-then-remove',
		okT1 === true && cT1.body && cT1.body.action === 'add' && cT1.body.folder === 'default' &&
		cT1.body.items[0].id === 'kuwo:55:Fav' && isFav === true &&
		okT2 === true && cT2.body && cT2.body.action === 'remove' &&
		cT2.body.folder === 'default' && cT2.body.ids[0] === 'kuwo:55:Fav',
		JSON.stringify(cT1) + ' || ' + JSON.stringify(cT2));

	/* 9. subscribeFolders 通知快照 + removeFavorite(id, folder) */
	var seen = null;
	var unsub = store.subscribeFolders(function (list) { seen = list; });
	currentDoc = doc([defaultFolder([]), { id: 'f3', name: '夹三', items: [] }]);
	var okRem2 = await store.removeFavorite('kuwo:55:Fav', 'f3');
	var cRem2 = lastCall();
	unsub();
	step('subscribe-folders-and-removeFavorite-folder',
		okRem2 === true && cRem2.body.action === 'remove' && cRem2.body.folder === 'f3' &&
		seen instanceof Array && seen.length === 2 && seen[1].name === '夹三',
		JSON.stringify(cRem2));

	/* 10. 非浏览器（无 fetch）时 loadFavorites 安全降级 */
	var savedFetch = global.fetch;
	global.fetch = undefined;
	var lf = await store.loadFavorites();
	global.fetch = savedFetch;
	step('no-fetch-load-resolves-snapshot', lf instanceof Array);

	/* 11-13. 队列页收藏带 folder（2027-01-01）：favStore 收 folder 参数，
	 *        默认夹可改名（服务端 renameFolder 对 default 无保护，前端不许挡） */
	currentDoc = doc([defaultFolder([]), { id: 'f9', name: '队列落点', items: [] }]);
	await store.loadFavorites();
	var qFav = { source: 'kuwo', rid: '77', name: 'QueueFav' };
	var okQ = await store.toggleFavorite(qFav, 'f9');
	var cQ = lastCall();
	step('queue-toggle-favorite-carries-selected-folder',
		okQ === true && cQ.method === 'POST' && cQ.url === '/api/favorites' &&
		cQ.body.action === 'add' && cQ.body.folder === 'f9' &&
		cQ.body.items[0].id === 'kuwo:77:QueueFav',
		JSON.stringify(cQ));

	currentDoc = doc([defaultFolder([]), { id: 'f9', name: '队列落点', items: [
		{ id: 'kuwo:77:QueueFav', name: 'QueueFav', artist: '', album: '', duration: 0, rid: '77', source: 'kuwo' }
	] }]);
	await store.loadFavorites();
	var favSeenDefault = store.isFavorite(qFav);
	var favSeenF9 = store.isFavorite(qFav, 'f9');
	step('folder-scoped-isFavorite-does-not-leak-across-folders',
		favSeenDefault === false && favSeenF9 === true,
		'default=' + favSeenDefault + ' f9=' + favSeenF9);

	currentDoc = doc([defaultFolder([]), { id: 'f9', name: '队列落点', items: [] }]);
	var okRenameDefault = await store.renameFolder('default', '我的默认夹');
	var cRen2 = lastCall();
	step('rename-folder-accepts-default-id-without-client-guard',
		okRenameDefault === true && cRen2.body.action === 'renameFolder' &&
		cRen2.body.folder === 'default' && cRen2.body.name === '我的默认夹',
		JSON.stringify(cRen2));

	console.log('FAV2-TEST passed=' + passed + ' failed=' + failed);
	if (failed > 0) process.exit(1);
}

main().catch(function (err) {
	console.log('FAIL unexpected: ' + (err && err.stack ? err.stack : String(err)));
	console.log('FAV2-TEST passed=' + passed + ' failed=' + (failed + 1));
	process.exit(1);
});
