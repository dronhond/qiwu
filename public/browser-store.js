let opening;
let databaseName = 'qiwu-art-preview';
function openStore() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const req = indexedDB.open(databaseName, 1);
      req.onupgradeneeded = () => {
        req.result.createObjectStore('meta', {keyPath: 'key'});
        req.result.createObjectStore('blobs');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { opening = null; reject(Error('浏览器存储不可用，请检查隐私设置。')); };
    });
  }
  return opening;
}
async function read(store, key) {
  const db = await openStore();
  return new Promise((resolve, reject) => {
    const source = db.transaction(store).objectStore(store);
    const req = key === undefined ? source.getAll() : source.get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(Error('无法读取本机文件。'));
  });
}
async function change(operation) {
  const db = await openStore();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['meta','blobs'], 'readwrite');
    tx.oncomplete = resolve;
    tx.onabort = () => reject(Error(tx.error?.name === 'ConstraintError' ? '该目录中已有同名文件。' : '保存失败，请检查浏览器剩余空间。'));
    operation(tx.objectStore('meta'),tx.objectStore('blobs'));
  });
}
export const device = {
  bind(scope) {
    const name = 'qiwu-workspace.' + encodeURIComponent(scope);
    if (opening && name !== databaseName) throw Error('工作区已切换，请刷新页面。');
    databaseName = name;
  },
  list: () => read('meta'),
  blob: key => read('blobs',key),
  put: (meta,file) => change((m,b) => {m.add(meta); b.add(file,meta.key);}),
  remove: key => change((m,b) => {m.delete(key); b.delete(key);})
};
