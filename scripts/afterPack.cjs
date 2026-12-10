/**
 * electron-builder afterPack 钩子：从 win-unpacked 里剔除用不到的二进制，压安装包体积。
 *
 * 背景：安装包已顶到 Gitee 单附件 100MB 上限。压缩链路本身没有余量（7z -mx=9 最高档 +
 * NSIS 原样存储不二次压缩），能动的只有「包里到底装了什么」。逐项实测压缩贡献后，
 * 这三个是唯一「体积大 + 本应用确实不用」的组合：
 *
 *   dxcompiler.dll      25.0MB 原始 / 6.4MB 压缩 —— DirectX Shader Compiler，只服务
 *                       Dawn(WebGPU) 与 D3D12 后端的着色器编译。本项目不用 WebGPU。
 *                       注意：ANGLE 的 D3D11 后端走的是 d3dcompiler_47（fxc），
 *                       即硬件加速渲染不受影响，所以 d3dcompiler_47 必须保留。
 *   vk_swiftshader.dll   5.2MB 原始 / 1.4MB 压缩 —— 软件 Vulkan 光栅器，仅当进程显式
 *                       请求 Vulkan 后端时加载；缺失时 Chromium 回退 CPU 合成（正常渲染）。
 *   vulkan-1.dll         0.9MB 原始 / 0.3MB 压缩 —— Vulkan loader 桩，上面那个的同伴。
 *
 * 实测（Electron 45.7.0 / 1.10.1）：移除后 win-unpacked 直接启动、CDP 验证渲染层正常
 * （导航 10 项 + 终端连接列表正常），无白屏、无启动失败。
 *
 * 若将来引入 WebGPU / WebGL2(Vulkan) 相关能力，删掉这里对应项即可恢复。
 */
const fs = require('node:fs')
const path = require('node:path')

/** 相对 appOutDir 的待删列表（仅 Windows 构建） */
const PURGE = ['dxcompiler.dll', 'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll']

/** @param {import('electron-builder').AfterPackContext} context */
module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return

  const appOutDir = context.appOutDir
  let freed = 0
  for (const name of PURGE) {
    const target = path.join(appOutDir, name)
    try {
      const st = fs.statSync(target)
      fs.unlinkSync(target)
      freed += st.size
      console.log(`  • 剔除 ${name}  ${(st.size / 1048576).toFixed(2)} MB`)
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
      // 不存在就跳过：Electron 版本差异会让某些文件本来就不在，不该让构建失败
    }
  }
  if (freed > 0) {
    console.log(`  • 共减少 ${(freed / 1048576).toFixed(2)} MB 原始体积（压缩后约减 7MB）`)
  }
}
