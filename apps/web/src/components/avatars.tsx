/**
 * DSH Spaces 的 20 个普通头像，复用其 128 × 128 界面资源。
 * 图片从隔壁 src/shared/space-avatars.ts 原样提取，存放在 public/avatars/dsh-spaces。
 * 头像仅用于识别执行配置，不携带能力或角色设定。
 */
export interface AvatarPreset {
  id: string
  name: string
  image: string
}

function preset(id: string, name: string): AvatarPreset {
  return { id, name, image: `${import.meta.env.BASE_URL}avatars/dsh-spaces/${id}.png` }
}

export const AVATAR_PRESETS: AvatarPreset[] = [
  preset('mint-bunny', '薄荷兔'),
  preset('peach-buns', '桃桃丸子'),
  preset('amber-fox', '琥珀狐'),
  preset('lavender-witch', '丁香魔女'),
  preset('lemon-beret', '柠檬贝雷'),
  preset('cocoa-bear', '可可熊'),
  preset('silver-headphones', '银色音符'),
  preset('rose-ribbon', '玫瑰缎带'),
  preset('teal-dragon', '青碧龙'),
  preset('snow-glasses', '雪团眼镜'),
  preset('indigo-cat', '靛蓝猫'),
  preset('apricot-puppy', '杏色小犬'),
  preset('sage-sprout', '鼠尾草芽'),
  preset('plum-star', '梅紫星星'),
  preset('aqua-jelly', '水母泡泡'),
  preset('coral-pirate', '珊瑚船长'),
  preset('cream-sheep', '奶油绵羊'),
  preset('black-white', '棋盘熊猫'),
  preset('sky-pilot', '晴空飞行'),
  preset('ruby-antlers', '红枫小鹿'),
]

export const DEFAULT_AVATAR_ID = 'mint-bunny'

// 已保存的旧 SVG 编号继续稳定对应一个头像；无需改写数据库。
const LEGACY_AVATAR_IDS: Readonly<Record<string, string>> = {
  'chestnut-bob': 'cocoa-bear',
  'linen-buns': 'peach-buns',
  'ink-long': 'black-white',
  'ash-short': 'silver-headphones',
  'amber-pony': 'amber-fox',
  'indigo-glasses': 'snow-glasses',
  'tan-curly': 'apricot-puppy',
  'honey-ribbon': 'rose-ribbon',
}

export function findPreset(id: string | null | undefined): AvatarPreset {
  const currentId = id ? LEGACY_AVATAR_IDS[id] ?? id : DEFAULT_AVATAR_ID
  return AVATAR_PRESETS.find((item) => item.id === currentId) ?? AVATAR_PRESETS[0]!
}
