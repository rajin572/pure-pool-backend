// Lists backend routes that are missing from the Postman collection (maintenance helper).
import fs from 'node:fs';
process.env.JWT_ACCESS_SECRET ||= 'x'.repeat(48);
process.env.JWT_REFRESH_SECRET ||= 'y'.repeat(48);
const { default: routes } = await import('../src/routes/index.js');
const { authenticate } = await import('../src/middleware/auth.js');

function inventory(router, guarded = false) {
  const result = [];
  for (const layer of router.stack) {
    if (layer.handle === authenticate) {
      guarded = true;
      continue;
    }
    if (layer.route)
      for (const method of Object.keys(layer.route.methods))
        result.push({ name: `${method.toUpperCase()} ${layer.route.path}`, protected: guarded });
    else if (layer.handle?.stack) result.push(...inventory(layer.handle, guarded));
  }
  return result;
}
const flat = (items) => items.flatMap((i) => (i.item ? flat(i.item) : [i]));
const postman = JSON.parse(
  fs.readFileSync('postman/Pure_Pool_API.postman_collection.json', 'utf8'),
);
const have = new Set(
  flat(postman.item).map((i) => {
    const raw = typeof i.request.url === 'string' ? i.request.url : i.request.url.raw;
    const path = raw.replace('{{baseUrl}}/api/v1', '').split('?')[0];
    return `${i.request.method} ${path.replace(/\{\{\w+\}\}/g, ':x')}`;
  }),
);
const missing = inventory(routes).filter((r) => !have.has(r.name.replace(/:\w+/g, ':x')));
console.log(JSON.stringify(missing, null, 1));
console.log('registered', inventory(routes).length, 'missing', missing.length);
