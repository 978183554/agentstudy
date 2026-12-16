/// <reference types="vite/client" />

// vite/client 已经声明了 *.css / *.svg / import.meta.env 等，这里只做兜底，
// 防止将来换构建工具或升级 Vite 时类型声明断档。
declare module '*.css' {
  const css: string
  export default css
}
