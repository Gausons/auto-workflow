export const presets = { silk: '蓝紫流光', lagoon: '薄荷海岸', dawn: '桃色晨曦', plain: '素白' };
export type Background = { selected: keyof typeof presets | 'custom'; image?: Blob };
export const defaultBackground: Background = { selected: 'silk' };

// Store the selection and photo atomically, outside the synchronous localStorage quota.
export async function backgroundRecord(key: string, next?: Background): Promise<Background> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('agentflow.appearance', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('backgrounds');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<Background>((resolve, reject) => {
      const transaction = db.transaction('backgrounds', next ? 'readwrite' : 'readonly');
      const store = transaction.objectStore('backgrounds');
      const read = next ? undefined : store.get(key);
      if (next) store.put(next, key);
      transaction.onabort = () => reject(transaction.error);
      transaction.oncomplete = () => {
        const value: Background | undefined = next ?? read?.result;
        if (!value) return resolve(defaultBackground);
        const image = value.image instanceof Blob && value.image.type === 'image/jpeg' ? value.image : undefined;
        const selected = Object.hasOwn(presets, value.selected) || (value.selected === 'custom' && image)
          ? value.selected : defaultBackground.selected;
        resolve({ selected, image });
      };
    });
  } finally {
    db.close();
  }
}

export async function prepareBackground(file: File): Promise<Blob> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('请选择 JPG、PNG 或 WebP 图片。');
  if (file.size > 10 * 1024 * 1024) throw new Error('图片太大，请选择不超过 10 MB 的图片。');
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) throw new Error('图片无法读取，请更换图片。');
  try {
    const scale = Math.min(1, 2560 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('浏览器无法处理图片。');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('图片处理失败，请尝试更小的图片。')), 'image/jpeg', 0.88);
    });
  } finally {
    bitmap.close();
  }
}
