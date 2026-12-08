/* ===== 枪械与枪皮目录（前后端共用，唯一权威来源）============================
   这个文件只放数据，不放任何逻辑：
     · 浏览器：<script src="gun-skins.js"> 挂到 window.GUN_SKIN_CATALOG
     · 服务端：require('./gun-skins.js') 拿到同一份对象

   以后新增一把枪或一张皮，只在这个文件里加一条，下面这些地方全部自动跟上，
   不用再去任何代码里补名单：
     后台「皮肤管理」列表 / 限免与赠送校验 / 联机枪皮白名单 /
     前端皮肤市场方格 / 缩略图与预览 / 公开皮肤 / 分类 tab / 出生默认配装

   字段说明
     cats     分类 tab，顺序即界面顺序，fit 是 3D 预览的最长边尺寸
     weapons  枪型，顺序即后台分组顺序
       id       武器 id（存档、网络、皮肤键都用它，定了就别改）
       name     后台与市场里显示的枪名
       cat      所属分类 id
       default  true 表示这个分类出生时默认用这把枪（每类只标一把）
       skins    这把枪的皮肤，第一项必须是 id 为 default 的原皮
     skins[]
       id          皮肤 id（存档与网络用，定了就别改）
       name        显示名
       freeForAll  true 表示全员可用，不参与限免也不需要在后台开放
                   不写就是默认需要「已拥有 / 限免 / 后台赠送」才可用

   只有「新皮肤要专属 3D 模型」时才需要去 game.js 的 GUN_SKIN_BUILDS 加一个
   建模函数；不写就自动沿用该枪原皮的模型，不会崩、也不会留空格子。
   玩家可见文案一律不用点号，分隔用全角空格。
*/
(function(root){
  var DATA = {
    cats: [
      { id:'rifle',   name:'步枪',   fit:1.35 },
      { id:'pistol',  name:'手枪',   fit:0.78 },
      { id:'shotgun', name:'霰弹枪', fit:1.35 },
      { id:'sniper',  name:'狙击枪', fit:1.35 },
      { id:'grenade', name:'投掷物', fit:0.52 }
    ],
    weapons: [
      { id:'rifle', name:'M416', cat:'rifle', default:true, skins:[
        { id:'default', name:'默认' },
        { id:'carbine', name:'精改 M416' },
        { id:'gold',    name:'鎏金 M416' },
        { id:'photo',   name:'玉米 M416', freeForAll:true }
      ]},
      { id:'ak47', name:'AK-47', cat:'rifle', skins:[
        { id:'default', name:'默认' },
        /* 普通皮肤：走后台限免 / 赠送 / 已拥有那套权限，不标 freeForAll。
           玩家选过哪张皮由本地存档 + 云端 gskins 记住，和权限判定分开。 */
        { id:'gold',    name:'黄金 AK47' },
        { id:'diamond', name:'钻石冰 AK47', freeForAll:true },
        { id:'flame',   name:'火焰红 AK47', freeForAll:true }
      ]},
      { id:'shotgun', name:'DBS-12 双管霰弹枪', cat:'shotgun', default:true, skins:[
        { id:'default',  name:'默认' },
        { id:'gold',     name:'赤红 DBS-12' },
        { id:'puregold', name:'纯金 DBS-12' },
        { id:'diamond',  name:'冰钻 DBS-12' }
      ]},
      /* SPAS-12 保留为独立枪型，原皮和三张旧皮都还在这把枪下面，
         不再被 S686 占用；它不进出生槽位，只在枪皮入口/图鉴里可选。 */
      { id:'spas12', name:'SPAS-12', cat:'shotgun', skins:[
        { id:'default',  name:'默认' },
        { id:'gold',     name:'赤红 SPAS-12' },
        { id:'puregold', name:'纯金 SPAS-12' },
        { id:'diamond',  name:'冰钻 SPAS-12' }
      ]},
      { id:'pistol', name:'沙鹰', cat:'pistol', default:true, skins:[
        { id:'default',  name:'默认' },
        { id:'gold',     name:'香槟沙鹰' },
        { id:'puregold', name:'纯金沙鹰' },
        { id:'diamond',  name:'冰钻沙鹰' }
      ]},
      { id:'sniper', name:'AWR 狙击枪', cat:'sniper', default:true, skins:[
        { id:'default', name:'默认' },
        { id:'gold',    name:'鎏金狙击' },
        { id:'black',   name:'暗黑狙击' },
        { id:'purple',  name:'赤红狙击' }
      ]},
      { id:'grenade', name:'手雷', cat:'grenade', default:true, skins:[
        { id:'default', name:'默认' },
        { id:'purple',  name:'紫晶手雷' },
        { id:'gold',    name:'纯金手雷' },
        { id:'black',   name:'暗黑手雷' }
      ]},
      /* 另外三种投掷物：模型就是对局里那三颗罐体，只挂原皮。
         分类同为「投掷物」，但都不标 default —— 出生配装的投掷物槽永远还是上面的手雷，
         这里只负责让枪皮入口把闪光 / 烟雾 / 燃烧瓶三颗也摆出来。 */
      { id:'flash',   name:'闪光弹', cat:'grenade', skins:[
        { id:'default', name:'默认' }
      ]},
      { id:'smoke',   name:'烟雾弹', cat:'grenade', skins:[
        { id:'default', name:'默认' }
      ]},
      { id:'molotov', name:'燃烧瓶', cat:'grenade', skins:[
        { id:'default', name:'默认' }
      ]}
    ]
  };
  if (typeof module === 'object' && module.exports) module.exports = DATA;
  else root.GUN_SKIN_CATALOG = DATA;
})(typeof window !== 'undefined' ? window : globalThis);
