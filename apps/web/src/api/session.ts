/**
 * 本机访问模型：Lachesis 只接受来自本机（127.0.0.1）且没有
 * Authorization 头的请求作为本机操作员，浏览器页面无需配对。
 * 这里只保留「委托来源」标识——创建任务时记下的来源标签。
 */

const REQUESTER_KEY = 'lachesis.requesterRef'

export function getRequesterRef(): string {
  try {
    return localStorage.getItem(REQUESTER_KEY) ?? 'web-operator'
  } catch {
    return 'web-operator'
  }
}

export function setRequesterRef(value: string): void {
  try {
    localStorage.setItem(REQUESTER_KEY, value)
  } catch {
    /* ignore */
  }
}
