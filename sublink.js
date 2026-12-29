// 参数:
//   name      订阅或组合订阅名称（必填，使用 url 时作为临时名称）
//   type      组合订阅填 1 / col / 组合
//   url       直接读取订阅链接（可选，需 encodeURIComponent）
//   includeUnsupportedProxy  true 时包含 SSR、Snell 等
//   secret    可选，写入面板（API 服务 / Clash API）的访问密钥
//   outbound  可选，自定义匹配规则: 组正则🏷节点正则🕳...（ℹ️ 表示忽略大小写）
//             不填或没有命中某个地区组时，使用下面的内置地区表

const { name, url, outbound = "", includeUnsupportedProxy, secret } = $arguments;
const type = /^1$|col|组合/i.test($arguments.type) ? "collection" : "subscription";

// 内置地区表: [组名, 节点名]。组名支持中英文，忽略国旗前缀
const REGIONS = [
  [/(HongKong|香港节点)$/, /港|hong\s?kong|🇭🇰|(?<![a-z])hk(?![a-z])/i],
  [/(United States|美国节点)$/, /美|united\s?states|🇺🇸|(?<![a-z])(us|usa)(?![a-z])/i],
  [/(Singapore|新加坡节点)$/, /新加坡|狮城|獅城|singapore|🇸🇬|(?<![a-z])sg(?![a-z])/i],
  [/(Germany|德国节点)$/, /德|germany|🇩🇪|(?<![a-z])de(?![a-z])/i],
  [/(Japan|日本节点)$/, /日本|东京|東京|大阪|japan|🇯🇵|(?<![a-z])jp(?![a-z])/i],
  [/(Taiwan|台湾节点)$/, /台湾|臺灣|台灣|台北|taiwan|🇹🇼|(?<![a-z])tw(?![a-z])/i],
];
// 订阅里的流量/到期提示等伪节点
const INFO_NODE = /剩余|到期|过期|官网|官址|套餐|流量\s*[:：]|expire|traffic\s*[:：]/i;

const log = (v) => console.log(`[sing-box 模板] ${v}`);
const toRegExp = (s) => new RegExp(s.replace("ℹ️", ""), s.includes("ℹ️") ? "i" : "");
const userRules = outbound
  .split("🕳")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [group, tag = ".*"] = s.split("🏷");
    return [toRegExp(group), toRegExp(tag)];
  });

// 1. 读取模板
const config = (ProxyUtils.JSON5 || JSON).parse($content ?? $files[0]);
config.outbounds ??= [];

// 2. 拉取节点
const data = JSON.parse(
  await produceArtifact({
    name,
    type,
    platform: "sing-box",
    produceOpts: {
      "include-unsupported-proxy": /^(true|1)$/i.test(includeUnsupportedProxy),
    },
    ...(url && { subscription: { name, url, source: "remote" } }),
  })
);

// 3. 过滤伪节点、重名节点、detour 悬空节点
const usedTags = new Set(
  [...config.outbounds, ...(config.endpoints ?? [])].map((o) => o.tag)
);
const isUsable = (p) =>
  p?.tag && !INFO_NODE.test(p.tag) && !usedTags.has(p.tag) && usedTags.add(p.tag);
let outbounds = (data.outbounds ?? []).filter(isUsable);
let endpoints = (data.endpoints ?? []).filter(isUsable);

for (let before = -1; before !== outbounds.length + endpoints.length; ) {
  before = outbounds.length + endpoints.length;
  const tags = new Set(
    [...config.outbounds, ...outbounds, ...endpoints].map((o) => o.tag)
  );
  const linked = (p) => !p.detour || tags.has(p.detour);
  outbounds = outbounds.filter(linked);
  endpoints = endpoints.filter(linked);
}

// 4. 迁移 1.15 弃用字段（1.17 移除）
endpoints.forEach((p) => {
  if (p.type === "wireguard") {
    p.peers?.forEach((peer) => delete peer.allowed_ips);
  }
});
[...outbounds, ...endpoints].forEach(({ tls }) => {
  if (!tls) return;
  if (tls.record_fragment === true) tls.fragment = "record";
  else if (tls.fragment === true) tls.fragment = "segment";
  else if (tls.fragment === false) delete tls.fragment;
  delete tls.record_fragment;
});

// ShadowTLS 辅助出站只供 detour 引用，不加入节点组
const proxies = [...outbounds, ...endpoints];
const detours = new Set(proxies.map((p) => p.detour).filter(Boolean));
const nodeTags = proxies
  .filter((p) => !(p.type === "shadowtls" && detours.has(p.tag)))
  .map((p) => p.tag);
if (!nodeTags.length) throw new Error(`没有可用节点，请检查订阅: ${name}`);

// 5. 节点填入地区组
let filled = 0;
const used = new Set();
for (const group of config.outbounds) {
  if (!Array.isArray(group.outbounds)) continue;
  let patterns = userRules.filter(([g]) => g.test(group.tag)).map(([, t]) => t);
  if (!patterns.length) {
    const region = REGIONS.find(([g]) => g.test(group.tag));
    if (region) patterns = [region[1]];
  }
  if (!patterns.length) continue;
  const matched = nodeTags.filter((t) => patterns.some((re) => re.test(t)));
  matched.forEach((t) => used.add(t));
  filled += matched.length;
  group.outbounds = [...new Set([...group.outbounds, ...matched])];
}
if (!filled) throw new Error("没有节点匹配任何地区组，请检查节点命名");
log(`可用节点 ${nodeTags.length} 个，未归入任何地区组 ${nodeTags.length - used.size} 个`);

// 6. 清理不存在的节点引用和空组（避免启动失败和静默直连）
for (;;) {
  const known = new Set([...config.outbounds, ...proxies].map((o) => o.tag));
  for (const group of config.outbounds) {
    if (!group.outbounds) continue;
    const missing = group.outbounds.filter((t) => !known.has(t));
    if (missing.length) log(`${group.tag} 移除不存在的成员: ${missing.join(", ")}`);
    group.outbounds = group.outbounds.filter((t) => known.has(t));
    if (group.default && !group.outbounds.includes(group.default)) {
      group.default = group.outbounds[0];
    }
  }
  const before = config.outbounds.length;
  config.outbounds = config.outbounds.filter((o) => o.outbounds?.length !== 0);
  if (config.outbounds.length === before) break;
}

// 7. 写入面板密钥和节点
if (secret) {
  for (const s of config.services ?? []) if (s.type === "api") s.secret = String(secret);
  const clash = config.experimental?.clash_api;
  if (clash) clash.secret = String(secret);
}
config.outbounds.push(...outbounds);
if (endpoints.length) config.endpoints = [...(config.endpoints ?? []), ...endpoints];

$content = JSON.stringify(config, null, 2);
