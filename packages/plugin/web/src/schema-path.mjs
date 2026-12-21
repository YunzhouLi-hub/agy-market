// blob URL 的 pathname 已包含来源，校验器拼接 origin 时需要相对根路径。
const page = globalThis.location;
const schemaPath = page?.protocol === 'blob:' ? '/' : page?.pathname;
export { schemaPath as 'self.location.pathname' };
