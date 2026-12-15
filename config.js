// 黄果解析站 · 集中配置
// 以后上游换域名、切换自己的 Worker、更新封面密钥或加密通道参数时，只需修改此文件。
window.HG_CONFIG = {
  // 上游源站地址
  site: 'https://huangguoai.io',

  // 播放解析 Worker 地址（部署完你自己的 Cloudflare Worker 后，替换为你的 *.workers.dev 地址）
  worker: 'https://huangguo-parser.13681235735.workers.dev',

  // 列表每页条数
  pageSize: 50,

  // 封面 AES-CBC 解密参数（需与 Worker 环境变量 IMG_KEY / IMG_IV 一致）
  imgKey: 'f5d965df75336270',
  imgIv: '97b60394abc2fbe1',

  // 反爬签名密钥（仅在你的 Worker 配置了 HG_SIG_SECRET 时需要保持一致）
  sigSecret: 'hg-dx150-2026-11-w7Qm4pLz',

  // 加密通道参数
  dxProtocol: 'dx150-edge-v1',
  dxEndpoints: {
    user: '/api/user/request',
    playback: '/api/playback/request',
    public: '/api/public/request',
    dynamic: '/api/dynamic/request'
  },

  // hls.js 加载顺序：优先走公共 CDN（不消耗 Worker 额度），全部失败时自动回退到 Worker /hls.js
  hlsUrls: [
    'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js',
    'https://unpkg.com/hls.js@1.5.17/dist/hls.min.js'
  ]
};
