/**
 * @ 触发识别：只认富文本 <kb-contact data-id="<uid>">。
 * 服务端会解析这个标签并校验好友关系，非好友整条发送被拒（code 8112）。
 * 所以这条路径只在双方已互为好友时可用。
 */

/** kb-contact 的 data-id 属性有三种引号写法，都要覆盖。 */
function hasRichTag(content, uid) {
  const id = String(uid)
  return content.includes('data-id="' + id + '"')
    || content.includes("data-id='" + id + "'")
    || content.includes('data-id=' + id + ' ')
    || content.includes('data-id=' + id + '>')
    || content.includes('data-id=' + id + '/')
}

/**
 * 判断一条楼层是不是在叫我。
 *
 * @param {string} content 楼层 HTML 正文
 * @param {{uid: string|number}} me 我的身份
 * @returns {{hit: boolean, via: 'rich'|null}}
 */
export function matchTrigger(content, me) {
  return hasRichTag(String(content || ''), me.uid) ? { hit: true, via: 'rich' } : { hit: false, via: null }
}
