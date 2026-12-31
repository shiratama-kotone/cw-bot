// Chatwork Bot for Render (WebHook版 - 全ルーム対応)
// server.js

const express = require('express');
const axios = require('axios');
const cron = require('node-cron');
const { Pool } = require('pg');
const cheerio = require('cheerio');
const {
  Client, GatewayIntentBits, Events, REST, Routes,
  SlashCommandBuilder, ContextMenuCommandBuilder, ApplicationCommandType, AttachmentBuilder, PermissionFlagsBits, Partials
} = require('discord.js');

const app = express();
const port = process.env.PORT || 3000;

// ============================================================
// 環境変数（最初に全部定義）
// ============================================================
const CHATWORK_API_TOKEN              = process.env.CHATWORK_API_TOKEN || '';
const INFO_API_TOKEN                  = process.env.INFO_API_TOKEN || '';
const DIRECT_CHAT_WITH_DATE_CHANGE    = (process.env.DIRECT_CHAT_WITH_DATE_CHANGE || '405497983,407676893,415060980,406897783,391699365').split(',');
const LOG_ROOM_ID                     = '415060980';
const LOG_DESTINATION_ROOM_ID         = '420890621';
const DAY_JSON_URL                    = process.env.DAY_JSON_URL || 'https://raw.githubusercontent.com/shiratama-kotone/cw-bot/main/day.json';
const YUYUYU_ACCOUNT_ID               = '10544705';
const BOT_ACCOUNT_ID                  = '10386947';
const BOT_NORMAL_NAME                 = process.env.BOT_NAME || '白玉 湊音';
const BOT_NORMAL_ORG                  = process.env.BOT_ORG  || '';
const DISCORD_BOT_TOKEN               = process.env.DISCORD_BOT_TOKEN || '';
const DISCORD_WEBHOOK_URL             = process.env.DISCORD_WEBHOOK_URL || '';
// webhookURLからIDを抽出（ループ防止用）
// 例: https://discord.com/api/webhooks/1234567890/xxxx → '1234567890'
const DISCORD_WEBHOOK_ID = (() => {
  const m = DISCORD_WEBHOOK_URL.match(/\/webhooks\/(\d+)\//);
  return m ? m[1] : '';
})();
const DISCORD_BOT_USER_ID = '1491344529448501248'; // botのDiscordユーザーID
const DISCORD_BRIDGE_CW_ROOM_ID       = '415060980';
const DISCORD_BRIDGE_CHANNEL_ID       = '1371130293888745554';
const DISCORD_DATE_CHANGE_CHANNEL_ID  = '1501947796742344704';
const CW_ROOM_ID_FOR_DISCORD          = '415060980'; // Discordコマンドが対象とするCWルーム
const HOME_GUILD_ID                   = '1357745161907470336'; // 既存の固定チャンネル設定をDBへ移すときだけ使う（機能の制限には使わない）

const DISCORD_BBS_CHANNEL_ID          = '1512403977029816420';
const DISCORD_WELCOME_CHANNEL_ID      = '1512793318805995670';
const DISCORD_RULES_CHANNEL_ID        = '1369677945513443508';
const DISCORD_INTRO_CHANNEL_ID        = '1357983908691574875';
const DISCORD_LEVEL_UP_CHANNEL_ID     = '1501654246234390598';

const XP_TABLE=[[0,0],[10,100],[50,1000],[100,3000],[200,8000],[300,15000],[400,25000],[500,40000],[600,60000],[700,85000],[800,120000],[900,170000],[1000,250000]];
function totalXpForLevel(lv){if(lv<=0)return 0;for(let i=1;i<XP_TABLE.length;i++){const[l0,x0]=XP_TABLE[i-1],[l1,x1]=XP_TABLE[i];if(lv<=l1)return Math.round(x0+(lv-l0)/(l1-l0)*(x1-x0));}return Math.round(250000+(lv-1000)*800);}
function calcLevel(xp){let lo=0,hi=10000;while(lo<hi){const mid=(lo+hi+1)>>1;totalXpForLevel(mid)<=xp?lo=mid:hi=mid-1;}return lo;}

// ============================================================
// ============================================================
// レベリングシステム（addDiscordXp）
// ============================================================

const LEVEL_ROLES=[
  {level:10,roleId:'1512803149772226652'},{level:50,roleId:'1512803414042476617'},
  {level:100,roleId:'1512804446013358090'},{level:200,roleId:'1512804689744498688'},
  {level:300,roleId:'1512805503271571536'},{level:400,roleId:'1512805730829205675'},
  {level:500,roleId:'1512805854217371668'},{level:600,roleId:'1512805977924042802'},
  {level:700,roleId:'1512806132161450024'},{level:800,roleId:'1512806266047561758'},
  {level:900,roleId:'1512806383899119657'},{level:1000,roleId:'1512806527805952000'},
];
function getRoleForLevel(lv){let r=null;for(const lr of LEVEL_ROLES){if(lv>=lr.level)r=lr;}return r;}
function baseXpForLevel(lv){if(lv>=1000)return 5;if(lv>=500)return 3;if(lv>=100)return 2;return 1;}

async function addDiscordXp(member, guildId){
  if(!member||member.user.bot) return;
  // レベリングは /leveling でチャンネルを設定したサーバーだけで動く
  const lvChId = await getGuildChannel(guildId,'leveling');
  if(!lvChId) return;
  const userId = member.user.id;
  const cur = await dbQuery('SELECT xp,level FROM discord_levels WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
  const curLevel = cur.rows[0]?.level||0;
  let xpGain = baseXpForLevel(curLevel);
  try{ const fv=await dbQuery('SELECT 1 FROM fever WHERE room_id=$1 AND ends_at>NOW()',[CW_ROOM_ID_FOR_DISCORD]); if(fv.rowCount>0) xpGain*=10; }catch{}
  const r = await dbQuery(`INSERT INTO discord_levels (guild_id,user_id,xp,level) VALUES ($1,$2,$3,0)
    ON CONFLICT (guild_id,user_id) DO UPDATE SET xp=discord_levels.xp+$3,updated_at=NOW() RETURNING xp,level`,
    [guildId, userId, xpGain]);
  const {xp, level} = r.rows[0];
  const newLevel = calcLevel(xp);
  if(newLevel > level){
    await dbQuery('UPDATE discord_levels SET level=$1 WHERE guild_id=$2 AND user_id=$3',[newLevel,guildId,userId]);
    const lr = getRoleForLevel(newLevel);
    if(lr && member.guild?.roles.cache.has(lr.roleId) && !member.roles.cache.has(lr.roleId)){
      await member.roles.add(lr.roleId).catch(()=>{});
      const old = LEVEL_ROLES.filter(x=>x.roleId!==lr.roleId && member.roles.cache.has(x.roleId)).map(x=>x.roleId);
      if(old.length) await member.roles.remove(old).catch(()=>{});
    }
    const ch = member.guild?.channels.cache.get(lvChId);
    if(ch) await ch.send({embeds:[{
      description:`<@${userId}> レベルアップ！ **Lv${newLevel}** になったよ！`,
      color:0xf1c40f
    }]}).catch(()=>{});
  }
}

// チャンネル設定ヘルパー
// ============================================================
// 入室通知: /join-notice でチャンネルを設定したサーバーだけで動く
async function handleGuildMemberAdd(member){
  try{
    const chId = await getGuildChannel(member.guild.id,'join_notice');
    if(!chId) return;
    const ch = member.guild.channels.cache.get(chId) || await member.guild.channels.fetch(chId).catch(()=>null);
    if(!ch) return;
    await member.guild.members.fetch().catch(()=>{});
    const cnt = member.guild.members.cache.filter(m=>!m.user.bot).size;
    let desc = `現在のサーバーメンバーは**${cnt}人**です！`;
    // ルール・自己紹介チャンネルは、そのサーバーにあるときだけ案内する
    if(member.guild.channels.cache.has(DISCORD_RULES_CHANNEL_ID) && member.guild.channels.cache.has(DISCORD_INTRO_CHANNEL_ID))
      desc += `\n<#${DISCORD_RULES_CHANNEL_ID}> の確認と <#${DISCORD_INTRO_CHANNEL_ID}> をお願いします！`;
    await ch.send({embeds:[{title:`${member.displayName}さんこんにちは！`,description:desc,color:0x7289da,thumbnail:{url:member.user.displayAvatarURL()}}]});
  }catch(e){ console.error('[Discord]ようこそ:',e.message); }
}

// サーバーごとに入り切りできる機能（ダッシュボードの「機能のオン/オフ」にも出る）。どれも初期設定は無効。
const GUILD_FEATURES = [
  {key:'omikuji', label:'おみくじ', description:'「おみくじ」「おみくじ10連」の書き込みへの反応と、/normal-omikuji・/normal-omikuji-n・/omikuji-n のコマンド'},
];
async function isFeatureEnabled(guildId, feature){
  try{
    const r = await dbQuery('SELECT enabled FROM guild_features WHERE guild_id=$1 AND feature=$2',[guildId,feature]);
    return r.rowCount>0 && r.rows[0].enabled===true;
  }catch(e){ console.error('[Feature] 設定の取得エラー:', e.message); return false; }
}
async function setFeatureEnabled(guildId, feature, enabled){
  await dbQuery(`INSERT INTO guild_features (guild_id,feature,enabled) VALUES ($1,$2,$3)
    ON CONFLICT (guild_id,feature) DO UPDATE SET enabled=$3`,[guildId,feature,!!enabled]);
}
// 元のサーバーで今動いているおみくじを止めないよう、1回だけ「有効」にしておく（解除したあと再起動しても復活しない）
async function seedHomeGuildFeatures(){
  try{
    const done = await dbQuery("SELECT 1 FROM bot_meta WHERE key='seed_home_guild_features_v1'");
    if(done.rowCount) return;
    await dbQuery('INSERT INTO guild_features (guild_id,feature,enabled) VALUES ($1,$2,TRUE) ON CONFLICT (guild_id,feature) DO NOTHING',[HOME_GUILD_ID,'omikuji']);
    await dbQuery("INSERT INTO bot_meta (key,value) VALUES ('seed_home_guild_features_v1','done') ON CONFLICT (key) DO NOTHING");
    console.log('[DB] 元のサーバーのおみくじを有効として移したよ');
  }catch(e){ console.error('[DB] 機能設定の移行エラー:', e.message); }
}

// 以前は固定のチャンネルIDで動いていた機能を、/join-notice などと同じ「チャンネル設定」(guild_channels)に1回だけ移す。
// 移したあとは、ダッシュボードやコマンドで解除しても再起動で復活しない。
async function seedHomeGuildChannels(){
  try{
    const done = await dbQuery("SELECT 1 FROM bot_meta WHERE key='seed_home_guild_channels_v1'");
    if(done.rowCount) return;
    const seeds = [['chatwork',DISCORD_BRIDGE_CHANNEL_ID],['bbs',DISCORD_BBS_CHANNEL_ID],['leveling',DISCORD_LEVEL_UP_CHANNEL_ID],['join_notice',DISCORD_WELCOME_CHANNEL_ID]];
    for(const [type,ch] of seeds){
      await dbQuery('INSERT INTO guild_channels (guild_id,channel_type,channel_id) VALUES ($1,$2,$3) ON CONFLICT (guild_id,channel_type) DO NOTHING',[HOME_GUILD_ID,type,ch]);
    }
    await dbQuery("INSERT INTO bot_meta (key,value) VALUES ('seed_home_guild_channels_v1','done') ON CONFLICT (key) DO NOTHING");
    console.log('[DB] 固定チャンネルの設定を guild_channels に移したよ');
  }catch(e){ console.error('[DB] 固定チャンネルの移行エラー:', e.message); }
}

async function getGuildChannel(guildId, type) {
  const r = await dbQuery('SELECT channel_id FROM guild_channels WHERE guild_id=$1 AND channel_type=$2', [guildId, type]);
  return r.rows[0]?.channel_id || null;
}
async function setGuildChannel(guildId, type, channelId) {
  await dbQuery(`INSERT INTO guild_channels (guild_id,channel_type,channel_id) VALUES ($1,$2,$3)
    ON CONFLICT (guild_id,channel_type) DO UPDATE SET channel_id=$3,updated_at=NOW()`, [guildId, type, channelId]);
}

// ============================================================
// Server Status チャンネル自動更新
// ============================================================
// 総メッセージ数の簡易カウント（全テキストチャンネルのメッセージ数合計は重すぎるので
// DBに別途カウンタを持つ。初期値は0で、NGワード検知時にインクリメントする代わりに
// guild.channels.cache のapproximateMessageCount等がないため、定期更新時に
// 各チャンネルのfetchedMessages件数を計上する代わりに guild.approximateMemberCount を使う）
// ※ 総メッセージ数はDiscord APIでは取得できないため、botが観測したメッセージ数をDBに蓄積する
async function ensureServerStatusChannels(guild) {
  const { PermissionsBitField, ChannelType } = require('discord.js');
  const everyone = guild.roles.everyone;
  const denyAll = [PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.Connect];
  const allowView = [PermissionsBitField.Flags.ViewChannel];

  const r = await dbQuery('SELECT * FROM server_status_channels WHERE guild_id=$1', [guild.id]);
  let row = r.rows[0];

  // カテゴリが存在するか確認、なければ作成
  let category = row?.category_id ? guild.channels.cache.get(row.category_id) : null;
  if (!category) {
    category = await guild.channels.create({
      name: 'サーバー概要', type: ChannelType.GuildCategory,
      permissionOverwrites: [{ id: everyone.id, deny: denyAll }],
    });
  }

  const chDefs = [
    { key: 'total_members_ch', label: '総メンバー数：---' },
    { key: 'members_ch',       label: 'メンバー数：---' },
    { key: 'bots_ch',          label: 'bot数：---' },
    { key: 'channels_ch',      label: 'チャンネル数：---' },
    { key: 'roles_ch',         label: 'ロール数：---' },
    { key: 'total_messages_ch',label: '総メッセージ数：---' },
    { key: 'private_ch',       label: 'プライベートCH数：---' },
  ];

  const chIds = {};
  for (const def of chDefs) {
    // 既存チャンネルが生きているか確認
    const existing = row?.[def.key] ? guild.channels.cache.get(row[def.key]) : null;
    if (existing) {
      chIds[def.key] = existing.id;
    } else {
      // なければ作成
      const ch = await guild.channels.create({
        name: def.label, type: ChannelType.GuildVoice, parent: category.id,
        permissionOverwrites: [{ id: everyone.id, deny: denyAll, allow: allowView }],
      });
      chIds[def.key] = ch.id;
    }
  }

  await dbQuery(`INSERT INTO server_status_channels (guild_id,category_id,total_members_ch,members_ch,bots_ch,channels_ch,roles_ch,total_messages_ch,private_ch)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (guild_id) DO UPDATE SET
    category_id=$2,total_members_ch=$3,members_ch=$4,bots_ch=$5,channels_ch=$6,roles_ch=$7,total_messages_ch=$8,private_ch=$9,updated_at=NOW()`,
    [guild.id, category.id, chIds.total_members_ch, chIds.members_ch, chIds.bots_ch, chIds.channels_ch, chIds.roles_ch, chIds.total_messages_ch, chIds.private_ch]);

  return (await dbQuery('SELECT * FROM server_status_channels WHERE guild_id=$1', [guild.id])).rows[0];
}

async function updateServerStatus(guild) {
  try {
    const { PermissionsBitField, ChannelType } = require('discord.js');
    await guild.members.fetch();
    await guild.channels.fetch();
    const row = await dbQuery('SELECT * FROM server_status_channels WHERE guild_id=$1', [guild.id]);
    if (!row.rows.length || !row.rows[0].total_members_ch) return;
    const d = row.rows[0];
    const allMembers = guild.members.cache;
    const bots = allMembers.filter(m => m.user.bot).size;
    const humans = allMembers.size - bots;
    const everyone = guild.roles.everyone;
    // プライベートチャンネル = @everyoneがViewChannelを持っていないチャンネル
    const privateChCount = guild.channels.cache.filter(ch => {
      if(ch.type === ChannelType.GuildCategory) return false;
      const perms = ch.permissionsFor(everyone);
      return perms && !perms.has(PermissionsBitField.Flags.ViewChannel);
    }).size;
    // 総メッセージ数はDBカウンタから取得
    const msgRow = await dbQuery('SELECT count FROM discord_message_counts WHERE guild_id=$1', [guild.id]);
    const totalMessages = msgRow.rows.length ? Number(msgRow.rows[0].count) : 0;

    const map = {
      [d.total_members_ch]: `総メンバー数：${allMembers.size}人`,
      [d.members_ch]:        `メンバー数：${humans}人`,
      [d.bots_ch]:           `bot数：${bots}台`,
      [d.channels_ch]:       `チャンネル数：${guild.channels.cache.size}個`,
      [d.roles_ch]:          `ロール数：${guild.roles.cache.size}個`,
      [d.total_messages_ch]: `総メッセージ数：${totalMessages.toLocaleString()}件`,
    };
    if(d.private_ch) map[d.private_ch] = `プライベートCH数：${privateChCount}個`;

    for (const [chId, name] of Object.entries(map)) {
      if(!chId) continue;
      const ch = guild.channels.cache.get(chId);
      if (ch && ch.name !== name) await ch.setName(name).catch(()=>{});
    }
  } catch(e) { console.error('[ServerStatus] 更新エラー:', e.message); }
}

// ============================================================
// Discord NGワード処理
// ============================================================
// ============================================================
// メッセージの「こっそり報告」（メッセージ長押し → アプリ → 管理者にこっそり報告）
// ============================================================
const REPORT_CTX_NAME = '管理者にこっそり報告';
const REPORT_TIMEOUTS = [{minutes:10,label:'10分'},{minutes:60,label:'1時間'},{minutes:1440,label:'1日'},{minutes:10080,label:'7日'}];

function buildReportComponents(targetUserId){
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  const row1 = new ActionRowBuilder().addComponents(
    ...REPORT_TIMEOUTS.map(t=>new ButtonBuilder().setCustomId(`rpt:to:${targetUserId}:${t.minutes}`).setLabel(`タイムアウト ${t.label}`).setStyle(ButtonStyle.Secondary)));
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`rpt:kick:${targetUserId}`).setLabel('キック').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`rpt:ban:${targetUserId}`).setLabel('BAN').setStyle(ButtonStyle.Danger));
  return [row1,row2];
}

function buildReportEmbed(msg, reporterIds){
  const sentTs = Math.floor(msg.createdTimestamp/1000);
  const nowTs = Math.floor(Date.now()/1000);
  const atts = [...(msg.attachments?.values()||[])];
  const stickers = [...(msg.stickers?.values()||[])];
  const fields = [
    {name:'メッセージ送信者', value:`<@${msg.author.id}>\n${msg.author.tag}`, inline:true},
    {name:'チャンネル', value:`<#${msg.channelId}>`, inline:true},
    {name:'メッセージ', value:`[メッセージへ移動](${msg.url})`, inline:true},
    {name:'送信時刻', value:`<t:${sentTs}:F>`, inline:true},
    {name:'報告時刻', value:`<t:${nowTs}:F>`, inline:true},
    {name:'報告回数', value:`${reporterIds.length}回`, inline:true},
    {name:'報告者', value:reporterIds.map(id=>`<@${id}>`).join(' ').substring(0,1024)},
  ];
  if(atts.length) fields.push({name:'添付ファイル', value:atts.map(a=>`[${a.name}](${a.url})`).join('\n').substring(0,1024)});
  if(stickers.length) fields.push({name:'スタンプ', value:stickers.map(s=>s.name).join(', ').substring(0,1024)});
  const embed = {
    title: '報告されたメッセージ',
    description: ((msg.content||'').trim() || '(本文なし)').substring(0,3500),
    color: 0xe67e22,
    author: {name: msg.author.tag, icon_url: msg.author.displayAvatarURL()},
    fields,
    timestamp: new Date().toISOString(),
  };
  const img = atts.find(a=>a.contentType?.startsWith('image/'));
  if(img) embed.image = {url: img.url};
  return embed;
}

// 「管理者にこっそり報告」: 報告者には自分にだけ見える返信をする
async function handleMessageReport(interaction){
  await interaction.deferReply({ephemeral:true});
  const reply = text => interaction.editReply({content:text});
  try{
    if(!interaction.guild){ await reply('サーバー内でのみ使えるよ'); return; }
    const msg = interaction.targetMessage;
    if(msg.author.id === interaction.user.id){ await reply('自分のメッセージは報告できないよ'); return; }
    const guildId = interaction.guild.id;
    const reportChId = await getGuildChannel(guildId,'report');
    const reportCh = reportChId ? await interaction.guild.channels.fetch(reportChId).catch(()=>null) : null;
    if(!reportCh){ await reply('報告の受付先が設定されていないよ。管理者に伝えてね'); return; }

    // 同じ人が同じメッセージを何度報告しても1回として数える
    const ins = await dbQuery('INSERT INTO message_report_entries (guild_id,message_id,reporter_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',[guildId,msg.id,interaction.user.id]);
    if(!ins.rowCount){ await reply('このメッセージはすでに報告済みだよ'); return; }
    const rep = await dbQuery('SELECT reporter_id FROM message_report_entries WHERE guild_id=$1 AND message_id=$2 ORDER BY id',[guildId,msg.id]);
    const reporterIds = rep.rows.map(r=>r.reporter_id);

    let sent;
    try{
      sent = await reportCh.send({embeds:[buildReportEmbed(msg,reporterIds)], components:buildReportComponents(msg.author.id)});
    }catch(e){
      // 送れなかったときは記録を戻して、もう一度報告できるようにする
      await dbQuery('DELETE FROM message_report_entries WHERE guild_id=$1 AND message_id=$2 AND reporter_id=$3',[guildId,msg.id,interaction.user.id]).catch(()=>{});
      console.error('[報告] 送信エラー:', e.message);
      await reply('報告の送信に失敗したよ。もう一度試してね');
      return;
    }

    // 前回の報告メッセージからボタンを外す（ボタンは最新の報告にだけ付ける）
    const prev = await dbQuery('SELECT last_report_channel_id,last_report_message_id FROM message_reports WHERE guild_id=$1 AND message_id=$2',[guildId,msg.id]);
    if(prev.rowCount && prev.rows[0].last_report_message_id){
      const pc = await interaction.guild.channels.fetch(prev.rows[0].last_report_channel_id).catch(()=>null);
      const pm = pc ? await pc.messages.fetch(prev.rows[0].last_report_message_id).catch(()=>null) : null;
      if(pm) await pm.edit({components:[]}).catch(()=>{});
    }
    await dbQuery(`INSERT INTO message_reports (guild_id,message_id,author_id,last_report_channel_id,last_report_message_id) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (guild_id,message_id) DO UPDATE SET last_report_channel_id=$4,last_report_message_id=$5`,
      [guildId,msg.id,msg.author.id,reportCh.id,sent.id]);

    await reply('管理者にこっそり報告したよ。報告したことは他の人には見えないよ');
  }catch(e){
    console.error('[報告] エラー:', e.message);
    await interaction.editReply({content:'報告に失敗したよ…'}).catch(()=>{});
  }
}

// 報告メッセージのボタン（タイムアウト/キック/BAN）
async function handleReportButton(interaction){
  const parts = interaction.customId.split(':'); // rpt:to:<userId>:<minutes> / rpt:kick:<userId> / rpt:ban:<userId>
  const action = parts[1], userId = parts[2];
  const PF = PermissionFlagsBits;
  const need = action==='ban' ? PF.BanMembers : action==='kick' ? PF.KickMembers : PF.ModerateMembers;
  if(!interaction.guild || !interaction.memberPermissions?.has(need)){
    await interaction.reply({content:'この操作をする権限がないよ', ephemeral:true});
    return;
  }
  await interaction.deferReply({ephemeral:true});
  const guild = interaction.guild;
  const by = `報告メッセージへの対応: ${interaction.user.tag}`;
  let doneText = '', dmText = '';
  try{
    if(action==='ban'){
      await guild.members.ban(userId,{reason:by});
      doneText = 'BAN'; dmText = `**${guild.name}** からBANされたよ（管理者による対応）`;
    }else{
      const member = await guild.members.fetch(userId).catch(()=>null);
      if(!member){ await interaction.editReply({content:'そのユーザーはもうサーバーにいないみたい'}); return; }
      if(action==='kick'){
        await member.kick(by);
        doneText = 'キック'; dmText = `**${guild.name}** からキックされたよ（管理者による対応）`;
      }else if(action==='to'){
        const t = REPORT_TIMEOUTS.find(x=>String(x.minutes)===parts[3]);
        if(!t){ await interaction.editReply({content:'不明な操作だよ'}); return; }
        await member.timeout(t.minutes*60*1000, by);
        doneText = `タイムアウト（${t.label}）`; dmText = `**${guild.name}** でタイムアウトされたよ（${t.label}・管理者による対応）`;
      }else{ await interaction.editReply({content:'不明な操作だよ'}); return; }
    }
  }catch(e){
    console.error('[報告] 対応エラー:', e.message);
    await interaction.editReply({content:`実行に失敗したよ: ${e.message}\n（botの権限と、対象より上のロールかを確認してね）`});
    return;
  }
  // 対象ユーザーへのDM（報告があったことは伝えない）
  const target = await interaction.client.users.fetch(userId).catch(()=>null);
  if(target) target.send(dmText).catch(()=>{});
  // 報告メッセージを更新: ボタンを外して対応内容を追記
  try{
    const { EmbedBuilder } = require('discord.js');
    const embed = EmbedBuilder.from(interaction.message.embeds[0])
      .addFields({name:'対応', value:`${doneText}（実行者: <@${interaction.user.id}>・<t:${Math.floor(Date.now()/1000)}:F>）`})
      .setColor(0x95a5a6);
    await interaction.message.edit({embeds:[embed], components:[]});
  }catch(e){ console.error('[報告] 表示更新エラー:', e.message); }
  await interaction.editReply({content:`${doneText}を実行したよ`});
}

async function checkDiscordNgWords(message) {
  if (!message.guild) return;
  const excl = await dbQuery('SELECT 1 FROM discord_ng_exclude_channels WHERE guild_id=$1 AND channel_id=$2', [message.guild.id, message.channel.id]);
  if (excl.rowCount > 0) return;

  const ng = await dbQuery('SELECT pattern, is_regex FROM discord_ng_words WHERE guild_id=$1', [message.guild.id]);
  if (!ng.rowCount) return;

  // 英語大文字小文字・ひらがなカタカナを正規化した文字列で比較
  function normalize(str) {
    return str
      .toLowerCase()
      // カタカナ→ひらがな
      .replace(/[\u30A1-\u30F6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60));
  }

  const content = message.content || '';
  const normalizedContent = normalize(content);
  let matched = false;
  for (const row of ng.rows) {
    if (row.is_regex) {
      // 正規表現は i フラグで大文字小文字無視、カタカナ→ひらがな変換後にも適用
      try {
        const re = new RegExp(normalize(row.pattern), 'i');
        if (re.test(normalizedContent)) { matched = true; break; }
      } catch {}
    } else {
      if (normalizedContent.includes(normalize(row.pattern))) { matched = true; break; }
    }
  }
  if (!matched) return;

  // メッセージ削除
  await message.delete().catch(() => {});

  // 警告カウントをインクリメント
  const res = await dbQuery(`INSERT INTO discord_warnings (guild_id,user_id,count) VALUES ($1,$2,1)
    ON CONFLICT (guild_id,user_id) DO UPDATE SET count=discord_warnings.count+1,updated_at=NOW()
    RETURNING count`, [message.guild.id, message.author.id]);
  const count = res.rows[0]?.count || 1;

  let actionMsg = `NGワードが含まれていたよ！（警告${count}回目）`;
  // 処罰除外ユーザーは警告のみ（タイムアウト/BANはスキップ）
  const punishExempt = (await dbQuery('SELECT 1 FROM discord_punish_exempt WHERE guild_id=$1 AND user_id=$2',[message.guild.id,message.author.id])).rowCount>0;
  if (punishExempt && count >= 6) actionMsg += '\n処罰除外ユーザーのため、タイムアウト/BANはスキップしました。';
  try {
    const member = await message.guild.members.fetch(message.author.id).catch(() => null);
    if (member && !punishExempt) {
      if (count >= 21) {
        await member.ban({ reason: `NGワード違反 ${count}回` });
        actionMsg += '\n21回以上のため**BAN**しました。';
      } else if (count >= 11) {
        await member.timeout(27 * 24 * 60 * 60 * 1000, `NGワード違反 ${count}回`); // 27日（最大28日に近い値）
        actionMsg += '\n11回以上のためタイムアウト（上限）しました。';
      } else if (count >= 6) {
        await member.timeout(24 * 60 * 60 * 1000, `NGワード違反 ${count}回`); // 1日
        actionMsg += '\n6回以上のためタイムアウト（1日）しました。';
      }
    }
  } catch(e) { console.error('[NG] アクションエラー:', e.message); }

  // DMに通知
  message.author.send(`**NGワード警告**\n${actionMsg}`).catch(()=>{});

  // 管理者チャンネルに通知
  const adminChId = await getGuildChannel(message.guild.id, 'admin');
  if(adminChId){
    const adminCh = message.guild.channels.cache.get(adminChId);
    if(adminCh) adminCh.send({embeds:[{
      title:'NGワード検知',
      description:`<@${message.author.id}>（${message.author.tag}）\nチャンネル: <#${message.channel.id}>\n${actionMsg}`,
      color:0xe74c3c,
      footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}
    }]}).catch(()=>{});
  } else {
    // 管理者チャンネルが未設定なら元のチャンネルに送信
    const warn = await message.channel.send(`<@${message.author.id}> ${actionMsg}`).catch(() => null);
    if (warn) setTimeout(() => warn.delete().catch(() => {}), 8000);
  }
}
async function getEconomy(guildId,userId){
  const r=await dbQuery('SELECT * FROM discord_economy WHERE guild_id=$1 AND user_id=$2',[guildId,userId]);
  if(r.rows.length)return r.rows[0];
  await dbQuery(`INSERT INTO discord_economy (guild_id,user_id,wallet,bank,job,work_count,work_reset_date) VALUES ($1,$2,0,0,'ニート',0,CURRENT_DATE) ON CONFLICT DO NOTHING`,[guildId,userId]);
  return{wallet:0,bank:0,job:'ニート',work_count:0,work_reset_date:null,last_work_at:null};
}


const WEATHER_AREAS = [
  { name: 'さぽろー', code: '016010' },
  { name: 'おさかー', code: '270000' },
  { name: 'なごやー', code: '230010' },
  { name: 'ふくおかー', code: '400010' },
  { name: 'なはー',   code: '471010' }
];

// ============================================================
// PostgreSQL/Supabase接続
// ============================================================
const RAW_DB_URL = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || '';
let pool = null;
let dbAvailable = false;
// Chatwork名前変更のキューイング（DB回復時に1回だけ呼ぶ）
let pendingCwNameRestore = false;

function buildConnectionString(raw) {
  if (!raw) return '';
  // Supabase 直接接続 → Transaction mode pooler に変換
  // パスワードに @ が含まれても対応できるよう末尾から切り出す
  const supabaseRe = /^postgresql:\/\/([^:]+):(.+)@db\.([^.]+)\.supabase\.co:5432\/postgres$/;
  const m = raw.match(supabaseRe);
  if (m) {
    const [, user, pass, ref] = m;
    const poolUser = user.startsWith('postgres.') ? user : `postgres.${ref}`;
    const cs = `postgresql://${poolUser}:${encodeURIComponent(decodeURIComponent(pass))}@aws-0-ap-northeast-1.pooler.supabase.com:6543/postgres?pgbouncer=true`;
    console.log('[DB] Supabase pooler URLに変換:', cs.replace(/:[^@]+@/, ':***@'));
    return cs;
  }
  return raw;
}

function createPool() {
  const cs = buildConnectionString(RAW_DB_URL);
  if (!cs) return null;
  return new Pool({
    connectionString: cs,
    ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 15000,
    idleTimeoutMillis: 30000,
    max: 5,
  });
}

pool = createPool();

// DB回復通知（名前変更）を非同期で実行（dbQueryの外で）
async function onDbRecovered() {
  dbAvailable = true;
  console.log('[DB] 接続が回復したよ');
  try {
    const params = new URLSearchParams();
    params.append('name', BOT_NORMAL_NAME);
    if (BOT_NORMAL_ORG) params.append('organization_name', BOT_NORMAL_ORG);
    await axios.put('https://api.chatwork.com/v2/me', params, {
      headers: { 'X-ChatWorkToken': CHATWORK_API_TOKEN }
    });
    console.log(`[CW] 名前を ${BOT_NORMAL_NAME} に戻したよ`);
  } catch (e) { console.error('[CW] 名前変更失敗:', e.message); }
}

async function onDbFailed() {
  dbAvailable = false;
  console.error('[DB] 接続エラーが発生したよ');
  try {
    const params = new URLSearchParams();
    params.append('name', '白玉 湊音(DB接続失敗)');
    params.append('organization_name', '');
    await axios.put('https://api.chatwork.com/v2/me', params, {
      headers: { 'X-ChatWorkToken': CHATWORK_API_TOKEN }
    });
    console.log('[CW] 名前を DB接続失敗 に変更したよ');
  } catch (e) { console.error('[CW] 名前変更失敗:', e.message); }
}

async function dbQuery(text, params = []) {
  if (!pool) return { rows: [], rowCount: 0 };
  try {
    const result = await pool.query(text, params);
    if (!dbAvailable) {
      // 非同期で名前変更（awaitしない＝dbQueryをブロックしない）
      onDbRecovered().catch(() => {});
    }
    dbAvailable = true;
    return result;
  } catch (e) {
    const wasAvailable = dbAvailable;
    dbAvailable = false;
    if (wasAvailable) {
      onDbFailed().catch(() => {});
    }
    console.error('[DB] クエリエラー:', e.message);
    return { rows: [], rowCount: 0 };
  }
}

async function checkDbConnection() {
  if (!pool) { console.error('[DB] poolが未作成（URL未設定？）'); return false; }
  try {
    await pool.query('SELECT 1');
    dbAvailable = true;
    return true;
  } catch (e) {
    dbAvailable = false;
    console.error('[DB] 接続確認失敗:', e.message);
    return false;
  }
}

// ============================================================
// DB初期化
// ============================================================
async function initializeDatabase() {
  if (!pool) return;
  if (!await checkDbConnection()) { console.warn('[DB] 接続失敗 → テーブル初期化スキップ'); return; }
  try {
    await dbQuery(`CREATE TABLE IF NOT EXISTS webhooks (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, message_id BIGINT NOT NULL,
      account_id BIGINT NOT NULL, account_name TEXT, body TEXT, send_time BIGINT NOT NULL,
      update_time BIGINT, webhook_event_type TEXT, webhook_event_time BIGINT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(message_id))`);
    await dbQuery(`CREATE INDEX IF NOT EXISTS idx_webhooks_room_send ON webhooks(room_id, send_time)`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS message_logs (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, account_id BIGINT NOT NULL,
      message_body TEXT, send_time BIGINT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await dbQuery(`CREATE INDEX IF NOT EXISTS idx_message_logs_created ON message_logs(created_at)`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS jirai_toggles (
      id SERIAL PRIMARY KEY, toggle_name VARCHAR(50) UNIQUE NOT NULL,
      is_enabled BOOLEAN DEFAULT FALSE, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    for (const t of ['gakusei','nyanko_a','milk','admin','yuyuyu'])
      await dbQuery(`INSERT INTO jirai_toggles (toggle_name,is_enabled) VALUES ($1,false) ON CONFLICT DO NOTHING`, [t]);

    await dbQuery(`CREATE TABLE IF NOT EXISTS alarms (
      id SERIAL PRIMARY KEY, room_id BIGINT, discord_channel_id TEXT,
      scheduled_time TIMESTAMP NOT NULL, message TEXT NOT NULL,
      created_by BIGINT NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await dbQuery(`ALTER TABLE alarms ADD COLUMN IF NOT EXISTS discord_channel_id TEXT`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS total_message_counts (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, account_id BIGINT NOT NULL,
      message_count BIGINT DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(room_id, account_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS black_list (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, account_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(room_id, account_id))`);
    await dbQuery(`CREATE INDEX IF NOT EXISTS idx_bl ON black_list(room_id, account_id)`);
    // ブラックリスト判定の除外ユーザー（Chatwork: ルームごと / Discord: サーバーごと）
    await dbQuery(`CREATE TABLE IF NOT EXISTS black_list_exempt (
      id SERIAL PRIMARY KEY,
      room_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      UNIQUE(room_id, account_id))`);
    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_punish_exempt (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      UNIQUE(guild_id, user_id))`);
    // メッセージの「こっそり報告」: 報告者ごとの記録（回数は人数で数える）と、最新の報告メッセージの位置
    await dbQuery(`CREATE TABLE IF NOT EXISTS message_report_entries (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reporter_id TEXT NOT NULL,
      reported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, message_id, reporter_id))`);
    await dbQuery(`CREATE TABLE IF NOT EXISTS message_reports (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      author_id TEXT NOT NULL,
      last_report_channel_id TEXT,
      last_report_message_id TEXT,
      UNIQUE(guild_id, message_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS points (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, account_id BIGINT NOT NULL,
      point BIGINT DEFAULT 0, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(room_id, account_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS fever (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL UNIQUE, ends_at TIMESTAMP NOT NULL)`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_prohibit (
      id SERIAL PRIMARY KEY, channel_id TEXT NOT NULL UNIQUE, ends_at TIMESTAMP NOT NULL)`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS ng_words (
      id SERIAL PRIMARY KEY, room_id BIGINT NOT NULL, word TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(room_id, word))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_bridge (
      id SERIAL PRIMARY KEY, cw_message_id TEXT, discord_message_id TEXT,
      cw_account_id TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await dbQuery(`ALTER TABLE discord_bridge ADD COLUMN IF NOT EXISTS cw_account_id TEXT`);


    await dbQuery(`CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY, event_date TEXT NOT NULL, content TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, UNIQUE(event_date, content))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS voice_settings (
      id SERIAL PRIMARY KEY,
      scope TEXT NOT NULL,
      target_id TEXT NOT NULL,
      speaker_id INT DEFAULT 3,
      pitch DOUBLE PRECISION DEFAULT 0,
      speed DOUBLE PRECISION DEFAULT 1,
      intonation DOUBLE PRECISION DEFAULT 1,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(scope, target_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS voice_dictionary (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      word TEXT NOT NULL,
      reading TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, word))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_ng_words (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      pattern TEXT NOT NULL,
      is_regex BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, pattern))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_ng_exclude_channels (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      UNIQUE(guild_id, channel_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_warnings (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      count INT DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, user_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS server_status_channels (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL UNIQUE,
      category_id TEXT,
      total_members_ch TEXT,
      members_ch TEXT,
      bots_ch TEXT,
      channels_ch TEXT,
      roles_ch TEXT,
      total_messages_ch TEXT,
      private_ch TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);
    await dbQuery(`ALTER TABLE server_status_channels ADD COLUMN IF NOT EXISTS private_ch TEXT`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_message_counts (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL UNIQUE,
      count BIGINT DEFAULT 0)`);

    // チャンネル設定テーブル（/eew, /join-notice, /leveling, /chatwork, /bbs, /admin）
    await dbQuery(`CREATE TABLE IF NOT EXISTS guild_channels (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_type TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, channel_type))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS youtube_subscriptions (
      id SERIAL PRIMARY KEY,
      channel_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      destination_id TEXT NOT NULL,
      expires_at TIMESTAMP,
      lease_seconds INT DEFAULT 432000,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(channel_id, platform, destination_id))`);
    await dbQuery(`ALTER TABLE youtube_subscriptions ADD COLUMN IF NOT EXISTS platform TEXT`);
    await dbQuery(`ALTER TABLE youtube_subscriptions ADD COLUMN IF NOT EXISTS destination_id TEXT`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS youtube_sent_videos (
      id SERIAL PRIMARY KEY,
      video_id TEXT NOT NULL UNIQUE,
      notified_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`);

    // サーバーごとの機能のオン/オフ（初期設定は無効。行が無ければ無効として扱う）
    await dbQuery(`CREATE TABLE IF NOT EXISTS guild_features (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      feature TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE(guild_id, feature))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS bot_meta (
      key TEXT PRIMARY KEY,
      value TEXT)`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS contact_roles (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      role_id TEXT NOT NULL,
      UNIQUE(guild_id, role_id))`);

    await dbQuery(`CREATE TABLE IF NOT EXISTS discord_levels (
      id SERIAL PRIMARY KEY,
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      xp BIGINT DEFAULT 0,
      level INT DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(guild_id, user_id))`);

    console.log('[DB] テーブル初期化完了');
  } catch (e) { console.error('[DB] 初期化エラー:', e.message); }
}

// ============================================================
// 地雷トグル
// ============================================================
async function loadJiraiToggles() {
  const r = await dbQuery('SELECT toggle_name, is_enabled FROM jirai_toggles');
  const t = {};
  r.rows.forEach(row => { t[row.toggle_name] = row.is_enabled; });
  return t;
}
async function saveJiraiToggle(name, val) {
  await dbQuery('UPDATE jirai_toggles SET is_enabled=$1, updated_at=NOW() WHERE toggle_name=$2', [val, name]);
}

// ============================================================
// メモリストレージ
// ============================================================
const mem = {
  lastSentDates: new Map(),
  messageCounts: new Map(),
  roomResetDates: new Map(),
  lastEarthquakeId: null,
  lastNhkNewsId: null,
  sentWarnings: new Map(),
};

// ============================================================
// Chatwork APIレートリミット
// ============================================================
let apiCallTs = [];
async function apiCallLimiter() {
  const now = Date.now();
  apiCallTs = apiCallTs.filter(t => now - t < 10000);
  if (apiCallTs.length >= 10) {
    await new Promise(r => setTimeout(r, 10000 - (now - apiCallTs[0]) + 50));
  }
  apiCallTs.push(Date.now());
}

// ============================================================
// Chatwork絵文字カウント
// ============================================================
const CW_EMOJI_NO_P  = [':)',':(',':D','8-)',':o',';)',';(',':|',':*',':p',':^)','|-)',']:)','8-|',':#)',':/' ];
const CW_EMOJI_W_P   = ['sweat','blush','inlove','talk','yawn','puke','emo','nod','shake','^^;','whew','clap','bow','roger','flex','dance','gogo','think','please','quick','anger','devil','lightbulb','*','h','F','cracker','eat','^','coffee','beer','handshake','y','ec14'];
const esc = s => s.replace(/[-\/\\^$*+?.()|[\]{}]/g,'\\$&');
const EMOJI_RE = new RegExp(`(?:${CW_EMOJI_NO_P.map(esc).join('|')})|\\((${CW_EMOJI_W_P.map(esc).join('|')})\\)`,'g');
function countEmojis(text) {
  const clean = text.replace(/https?:\/\/[^\s\]）)]+/g,'').replace(/\[info\][\s\S]*?\[\/info\]/g,'').replace(/\[[^\]]+\]/g,'');
  return (clean.match(EMOJI_RE)||[]).length;
}

// APIキャッシュ
const API_CACHE = new Map();
function addToCache(k,v) { if(API_CACHE.size>=50) API_CACHE.delete(API_CACHE.keys().next().value); API_CACHE.set(k,v); }

// ============================================================
// day.json
// ============================================================
async function getTodaysEvents() {
  try {
    const jst = new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
    const key = `${String(jst.getMonth()+1).padStart(2,'0')}-${String(jst.getDate()).padStart(2,'0')}`;
    const r = await dbQuery('SELECT content FROM events WHERE event_date=$1 ORDER BY created_at',[key]);
    return r.rows.map(row=>row.content);
  } catch { return []; }
}

// ============================================================
// Chatwork ユーティリティ
// ============================================================
const CW = {
  async members(roomId) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}/members`,
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}})).data
        .map(m=>({account_id:m.account_id,name:m.name,role:m.role}));
    } catch { return []; }
  },
  async roomInfo(roomId) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}`,
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}})).data;
    } catch { return null; }
  },
  async send(roomId, msg) {
    await apiCallLimiter();
    try {
      return (await axios.post(`https://api.chatwork.com/v2/rooms/${roomId}/messages`,
        new URLSearchParams({body:msg}),
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}})).data.message_id;
    } catch (e) { console.error(`[CW] 送信エラー(${roomId}):`,e.message); return null; }
  },
  async getMessage(roomId, msgId) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}/messages/${msgId}`,
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}})).data;
    } catch { return null; }
  },
  async deleteMessage(roomId, msgId) {
    await apiCallLimiter();
    try {
      await axios.delete(`https://api.chatwork.com/v2/rooms/${roomId}/messages/${msgId}`,
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
      return true;
    } catch { return false; }
  },
  async isMember(roomId) {
    await apiCallLimiter();
    try {
      await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}`,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
      return true;
    } catch { return false; }
  },
  async getRoomMessages(roomId) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}/messages`,
        {headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN},params:{force:1}})).data||[];
    } catch { return []; }
  },
  async roomInfoWithToken(roomId, token) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}`,{headers:{'X-ChatWorkToken':token}})).data;
    } catch (e) { return e.response?.status===404?{error:'not_found'}:{error:'unknown'}; }
  },
  async membersWithToken(roomId, token) {
    await apiCallLimiter();
    try {
      return (await axios.get(`https://api.chatwork.com/v2/rooms/${roomId}/members`,{headers:{'X-ChatWorkToken':token}})).data
        .map(m=>({account_id:m.account_id,name:m.name,role:m.role}));
    } catch { return []; }
  },
  isAdmin(accountId, members) {
    const u = members.find(m=>m.account_id===accountId);
    return u?.role==='admin';
  },
  async nameById(targetId, cached=[], roomId=null) {
    const f = cached.find(m=>String(m.account_id)===String(targetId));
    if(f) return f.name;
    if(roomId) {
      const ms = await CW.members(roomId);
      const m = ms.find(m=>String(m.account_id)===String(targetId));
      if(m) return m.name;
    }
    try {
      await apiCallLimiter();
      const res = await axios.get('https://api.chatwork.com/v2/contacts',{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
      const c = res.data.find(c=>String(c.account_id)===String(targetId));
      if(c) return c.name;
    } catch {}
    return String(targetId);
  },
  async addBlackList(roomId, accountId) {
    await dbQuery('INSERT INTO black_list (room_id,account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[roomId,accountId]);
  },
  async isBlackListed(roomId, accountId) {
    const r = await dbQuery('SELECT 1 FROM black_list WHERE room_id=$1 AND account_id=$2',[roomId,accountId]);
    return r.rowCount>0;
  },
  // ブラックリスト判定の除外ユーザーか（除外ユーザーは自動フィルターの対象外・入室時の強制閲覧のみも無効）
  async isBlackExempt(roomId, accountId) {
    const r = await dbQuery('SELECT 1 FROM black_list_exempt WHERE room_id=$1 AND account_id=$2',[String(roomId),String(accountId)]);
    return r.rowCount>0;
  },
  async forceReadOnly(roomId, targetId, members) {
    try {
      const admins  = members.filter(m=>m.role==='admin').map(m=>String(m.account_id));
      const mems    = members.filter(m=>m.role==='member'&&String(m.account_id)!==String(targetId)).map(m=>String(m.account_id));
      const ro      = members.filter(m=>m.role==='readonly').map(m=>String(m.account_id));
      if(!ro.includes(String(targetId))) ro.push(String(targetId));
      const p = new URLSearchParams();
      if(admins.length) p.append('members_admin_ids',admins.join(','));
      if(mems.length)   p.append('members_member_ids',mems.join(','));
      if(ro.length)     p.append('members_readonly_ids',ro.join(','));
      await apiCallLimiter();
      await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
      return true;
    } catch { return false; }
  },
  async sendLog(userName, body, sourceRoomId) {
    if(sourceRoomId!==LOG_ROOM_ID) return;
    await CW.send(LOG_DESTINATION_ROOM_ID,`[info][title]${userName}[/title]${body}[/info]`).catch(()=>{});
  },
  drawOmikuji() {
    // 通常版（大凶が圧倒的に多い）
    if(Math.random()<0.002) return '湊音すぺしゃるっ！';
    const f=[{n:'大吉',w:0.01},{n:'中吉',w:0.02},{n:'吉',w:0.02},{n:'小吉',w:0.2},{n:'末吉',w:0.2},{n:'凶',w:0.5},{n:'大凶',w:99.05}];
    let r=Math.random()*f.reduce((s,x)=>s+x.w,0);
    for(const x of f){ if(r<x.w) return x.n; r-=x.w; }
    return '凶';
  },
  drawNormalOmikuji() {
    // 普通のおみくじ（均等に近い確率、大凶が極端に多くない）
    const f=[{n:'大吉',w:10},{n:'中吉',w:15},{n:'吉',w:20},{n:'小吉',w:20},{n:'末吉',w:15},{n:'凶',w:12},{n:'大凶',w:8}];
    let r=Math.random()*f.reduce((s,x)=>s+x.w,0);
    for(const x of f){ if(r<x.w) return x.n; r-=x.w; }
    return '吉';
  },
  summarizeOmikuji(results) {
    // 複数おみくじ結果を「大凶：XX、凶：XX...」形式にまとめる
    const count={};
    for(const r of results) count[r]=(count[r]||0)+1;
    const order=['湊音すぺしゃるっ！','大吉','中吉','吉','小吉','末吉','凶','大凶'];
    return order.filter(k=>count[k]).map(k=>`${k}：${count[k]}`).join('、');
  },
  async yesOrNo() {
    try { return (await axios.get('https://yesno.wtf/api')).data.answer||'no'; } catch { return Math.random()<0.5?'yes':'no'; }
  },
  async wikipedia(term) {
    const key=`wiki_${term}`, now=Date.now();
    if(API_CACHE.has(key)){ const c=API_CACHE.get(key); if(now-c.ts<300000) return c.d; }
    try {
      const sr = await axios.get(`https://ja.wikipedia.org/w/api.php?${new URLSearchParams({action:'opensearch',format:'json',search:term,limit:1,namespace:0,redirects:'resolve'})}`,{timeout:10000,headers:{'User-Agent':'ChatworkBot/1.0'}});
      if(!sr.data?.[1]?.length){ const r=`「${term}」に関する記事は見つからなかったよ`; addToCache(key,{d:r,ts:now}); return r; }
      const title=sr.data[1][0], url=sr.data[3][0];
      const er = await axios.get(`https://ja.wikipedia.org/w/api.php?${new URLSearchParams({action:'query',format:'json',prop:'extracts',exintro:true,explaintext:true,titles:title,redirects:1})}`,{timeout:10000,headers:{'User-Agent':'ChatworkBot/1.0'}});
      const pages=er.data?.query?.pages;
      if(pages){ const pid=Object.keys(pages)[0]; if(pid&&pid!=='-1'&&pages[pid]?.extract){ let s=pages[pid].extract; if(s.length>500) s=s.substring(0,500)+'...'; const r=`${s}\n\n元記事は ${url} だよっ！`; addToCache(key,{d:r,ts:now}); return r; } }
      const r=`「${term}」の情報を取得できなかったよ`; addToCache(key,{d:r,ts:now}); return r;
    } catch(e){ return `Wikipedia検索中にエラー: ${e.message}`; }
  },
  async scratchUser(username) {
    try {
      const d=(await axios.get(`https://api.scratch.mit.edu/users/${encodeURIComponent(username)}`)).data;
      const bio=d.profile?.bio||'', st=d.profile?.status||'';
      let r='';
      if(bio) r+=`[info][title]私について[/title]${bio}[/info]\n\n`;
      if(st)  r+=`[info][title]私が取り組んでいること[/title]${st}[/info]\n\n`;
      if(!bio&&!st) r=`[info][title]Scratchユーザー情報[/title]プロフィール情報がないよっ！[/info]\n\n`;
      return r+`ユーザーページ: https://scratch.mit.edu/users/${encodeURIComponent(username)}/`;
    } catch(e){ return e.response?.status===404?`「${username}」というScratchユーザーは見つからなかったよ`:`エラーが起きちゃった`; }
  },
  async scratchProject(id) {
    try {
      const d=(await axios.get(`https://api.scratch.mit.edu/projects/${id}`)).data;
      if(!d?.title) return 'プロジェクトが見つからなかったよ';
      return `[info][title]Scratchプロジェクト情報[/title]タイトル: ${d.title}\n作者: ${d.author.username}\n説明: ${d.description||'説明なし'}\nURL: https://scratch.mit.edu/projects/${id}/[/info]`;
    } catch { return 'Scratchプロジェクト情報の取得中にエラーが発生したよ'; }
  },
  async lyrics(url) {
    try {
      const res = await axios.get(url,{timeout:15000,headers:{'User-Agent':'Mozilla/5.0','Accept':'text/html','Accept-Language':'ja'}});
      const $   = cheerio.load(res.data);
      let title='', lyr='';
      if(url.includes('utaten.com')) {
        title=$('h2.newLyricTitle__main').text().trim()||$('title').text().split('の歌詞')[0].trim();
        $('span.rt,rp,rt').remove();
        lyr=($('div.hiragana').first().html()||'').replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').trim();
      } else if(url.includes('uta-net.com')) {
        title=$('h2.ms-2').text().trim()||$('h1').first().text().trim();
        lyr=($('div#kashi_area').first().html()||'').replace(/<br\s*\/?>/gi,'\n').replace(/<[^>]+>/g,'').trim();
      } else if(url.includes('atwiki.jp')) {
        const h3=$('h3:contains("曲紹介")');
        if(h3.length){ let c=h3.next(); while(c.length&&!c.is('h3')){ const mx=c.text().match(/曲名：[『「]?(.+?)[』」]?[（(]/); if(mx){title=mx[1].trim();break;} c=c.next(); } }
        if(!title){ title=$('title').text().trim(); if(title.includes(' - ')) title=title.split(' - ')[0].trim(); }
        const ls=$('h3:contains("歌詞")');
        if(!ls.length) return '歌詞セクションが見つからなかったよ';
        let lh='', c2=ls.next();
        while(c2.length){ if(c2.is('h3')&&c2.text().includes('関連動画')) break; if(c2.is('div')||c2.is('br')) lh+=$.html(c2); c2=c2.next(); }
        lyr=lh.replace(/<br\s*\/?>/gi,'\n').replace(/<div>/gi,'').replace(/<\/div>/gi,'\n').replace(/<[^>]+>/g,'').replace(/\n{3,}/g,'\n\n').trim();
      } else {
        return '対応していないURLだよっ！utaten.com、uta-net.com、またはatwiki.jpのURLを指定してねっ！';
      }
      if(!lyr) return '歌詞の取得に失敗しちゃった。URLを確認してくれるとうれしいな';
      if(lyr.length>3500) lyr=lyr.substring(0,3500)+'\n…（以下省略）';
      return `[info][title]${title||'不明'}の歌詞だよっ！[/title]${lyr}[/info]`;
    } catch(e){ return `歌詞の取得中にエラー: ${e.message}`; }
  },
  async weather(code) {
    try { return (await axios.get(`https://weather.tsukumijima.net/api/forecast/city/${code}`,{timeout:10000})).data; } catch { return null; }
  },
  async getJiraiProb(accountId, isAdmin) {
    let p=0.0005;
    const t=await loadJiraiToggles();
    const id=String(accountId);
    if(t.gakusei&&id==='9553691')  p=Math.max(p,0.25);
    if(t.nyanko_a&&id==='9487124') p=Math.max(p,1.0);
    if(t.milk&&id==='11092754')    p=Math.max(p,0.50);
    if(t.admin&&isAdmin)           p=Math.max(p,0.25);
    if(t.yuyuyu&&id==='10911090')  p=Math.max(p,0.75);
    return p;
  },
};

// ============================================================
// ランキングヘルパー
// ============================================================
function getTodayStartTs() {
  const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
  return Math.floor(new Date(jst.getFullYear(),jst.getMonth(),jst.getDate()).getTime()/1000);
}
async function getTodayCounts(roomId) {
  const r=await dbQuery(`SELECT account_id,COUNT(*) as count FROM webhooks WHERE room_id=$1 AND webhook_event_type='message_created' AND send_time>=$2 GROUP BY account_id ORDER BY count DESC`,[roomId,getTodayStartTs()]);
  return {rows:r.rows.map(x=>({accountId:String(x.account_id),count:parseInt(x.count)}))};
}
async function buildRankingMsg(title, data, members, roomId=null) {
  const rows=(data?.rows||[]);
  const total=rows.reduce((s,r)=>s+r.count,0);
  let msg=`[info][title]${title}[/title]\n`;
  if(!rows.length) msg+='今日のメッセージはまだないみたい。\n';
  else for(let i=0;i<rows.length;i++){
    const name=await CW.nameById(rows[i].accountId,members,roomId);
    msg+=`${i+1}位：${name} ${rows[i].count}コメ`;
    if(i<rows.length-1) msg+='\n[hr]';
    msg+='\n';
  }
  msg+=`\n合計：${total}コメ\n(ぼく込み)[/info]`;
  return msg;
}

// ============================================================
// WebHookメッセージ処理
// ============================================================
async function processWebHook(data) {
  try {
    // DB保存
    await dbQuery(`INSERT INTO webhooks (room_id,message_id,account_id,account_name,body,send_time,update_time,webhook_event_type,webhook_event_time)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (message_id) DO NOTHING`,
      [data.room_id,data.message_id,data.account_id,data.account?.name||null,data.body||'',
       data.send_time,data.update_time||null,data.webhook_event_type||'message_created',data.webhook_event_time||null]);

    // ログ保存
    if(String(data.room_id)===LOG_ROOM_ID&&(data.webhook_event_type||'message_created')==='message_created')
      await dbQuery('INSERT INTO message_logs (room_id,account_id,message_body,send_time) VALUES ($1,$2,$3,$4)',
        [data.room_id,data.account_id,data.body||'',data.send_time]).catch(()=>{});

    const {room_id:roomId, body:messageBody, message_id:messageId, account_id:accountId, account} = data;
    const eventType = data.webhook_event_type||'message_created';

    if(String(accountId)===BOT_ACCOUNT_ID) {
      // botのメッセージもDiscord転送対象にするが、コマンド処理等はスキップ
      if(String(roomId)===DISCORD_BRIDGE_CW_ROOM_ID && eventType==='message_created'){
        if(!isCwMsgFromDiscord(messageId)){
          const botName = account?.name || BOT_NORMAL_NAME;
          const txt = cwToDiscordText(messageBody);
          if(txt){
            const dids = await sendToDiscordEmbed({
              title: botName,
              description: txt.length>4096?txt.substring(0,4093)+'...':txt,
              color: 0x7289da,
              footer: 'Chatwork'
            });
            for(const did of dids){
              discordWebhookMsgIds.add(did);
              await dbQuery('INSERT INTO discord_bridge (cw_message_id,discord_message_id,cw_account_id) VALUES ($1,$2,$3)',
                [String(messageId),did,String(accountId)]).catch(()=>{});
            }
          }
        } else {
          cwMsgIdsFromDiscord.delete(String(messageId));
        }
      }
      return;
    }
    if(!roomId||!accountId||!messageBody) return;

    // 累計発言数
    if(eventType==='message_created')
      await dbQuery(`INSERT INTO total_message_counts (room_id,account_id,message_count) VALUES ($1,$2,1)
        ON CONFLICT (room_id,account_id) DO UPDATE SET message_count=total_message_counts.message_count+1,updated_at=NOW()`,
        [roomId,accountId]).catch(()=>{});

    // NGワードチェック
    if(eventType==='message_created'){
      const ngR=await dbQuery('SELECT word FROM ng_words WHERE room_id=$1',[roomId]);
      if(ngR.rowCount>0){
        const mems=await CW.members(roomId);
        if(!CW.isAdmin(accountId,mems)){
          // 英語大文字小文字・カタカナひらがなを正規化して比較
          const normMsg = messageBody.toLowerCase().replace(/[\u30A1-\u30F6]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60));
          const hit=ngR.rows.find(r=>{
            const normWord = r.word.toLowerCase().replace(/[\u30A1-\u30F6]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60));
            return normMsg.includes(normWord);
          });
          if(hit && !(await CW.isBlackExempt(roomId,accountId))){
            await CW.addBlackList(roomId,accountId);
            await CW.forceReadOnly(roomId,accountId,mems);
            const n=await CW.nameById(accountId,mems,roomId);
            await CW.send(roomId,`[picon:${accountId}]${n}ちゃんがNGワード「${hit.word}」を含むメッセージを送ったから閲覧のみにしたよ`);
          }
        }
      }
    }

    // ポイント付与
    if(eventType==='message_created'){
      const PRIV=['10911090','9553691'];
      const mems=await CW.members(roomId).catch(()=>[]);
      let bp=1;
      if(PRIV.includes(String(accountId))) bp=5;
      else if(CW.isAdmin(accountId,mems)) bp=2;
      const fv=await dbQuery('SELECT ends_at FROM fever WHERE room_id=$1 AND ends_at>NOW()',[roomId]);
      if(fv.rowCount>0) bp*=10;
      await dbQuery(`INSERT INTO points (room_id,account_id,point) VALUES ($1,$2,$3)
        ON CONFLICT (room_id,account_id) DO UPDATE SET point=points.point+$3,updated_at=NOW()`,
        [roomId,accountId,bp]).catch(()=>{});
    }

    // ウェルカム & ブラックリスト
    if(messageBody.includes('[dtext:chatroom_member_is]')&&messageBody.includes('[dtext:chatroom_added]')){
      const m=messageBody.match(/\[piconname:(\d+)\]/);
      if(m?.[1]){
        const uid=m[1];
        if(await CW.isBlackListed(String(roomId),uid) && !(await CW.isBlackExempt(roomId,uid))){
          await new Promise(r=>setTimeout(r,1500));
          const fm=await CW.members(roomId);
          await CW.forceReadOnly(roomId,uid,fm);
          await CW.send(roomId,`[To:${uid}][picon:${uid}]${await CW.nameById(uid,fm)}ちゃんはブラックリストに入ってるから閲覧のみにしたよ`);
        } else if(String(roomId)===LOG_ROOM_ID){
          const fm=await CW.members(roomId);
          await new Promise(r=>setTimeout(r,1000));
          await CW.send(roomId,`[To:${uid}][picon:${uid}]${await CW.nameById(uid,fm)}ちゃん\nこの部屋へようこそ！\nこの部屋は色々とおかしいけどよろしくね！`);
        }
      }
    }

    // 権限変更ブラックリストチェック
    if(messageBody.includes('[dtext:chatroom_member_is]')&&messageBody.includes('[dtext:chatroom_priv_changed]')){
      const m=messageBody.match(/\[piconname:(\d+)\]/);
      if(m?.[1]&&await CW.isBlackListed(String(roomId),m[1])&&!(await CW.isBlackExempt(roomId,m[1]))){
        await new Promise(r=>setTimeout(r,1500));
        const fm=await CW.members(roomId);
        const mem=fm.find(x=>String(x.account_id)===m[1]);
        if(mem&&mem.role!=='readonly'){
          await CW.forceReadOnly(roomId,m[1],fm);
          await CW.send(roomId,`[picon:${m[1]}]${await CW.nameById(m[1],fm)}ちゃんはブラックリストに入ってるから閲覧のみに戻したよ`);
        }
      }
    }

    // メッセージカウント
    {
      const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
      const td=jst.toISOString().split('T')[0];
      if(mem.roomResetDates.get(roomId)!==td){ mem.messageCounts.set(roomId,{}); mem.roomResetDates.set(roomId,td); }
      const rc=mem.messageCounts.get(roomId)||{};
      rc[accountId]=(rc[accountId]||0)+1;
      mem.messageCounts.set(roomId,rc);
    }

    const isDirectChat = data.room_type==='direct';
    let currentMembers=[], isSenderAdmin=true;
    if(!isDirectChat){ currentMembers=await CW.members(roomId); isSenderAdmin=CW.isAdmin(accountId,currentMembers); }

    let userName=account?.name||await CW.nameById(accountId,currentMembers);

    await CW.sendLog(userName,messageBody,roomId);

    // 転送（415060980 → 420890621 & Discord）
    if(String(roomId)===DISCORD_BRIDGE_CW_ROOM_ID){
      const editLabel=eventType==='message_updated'?'(編集)':'';
      await CW.send(LOG_DESTINATION_ROOM_ID,`[info][title]${userName}${editLabel}[/title]${messageBody}[/info]`).catch(()=>{});
      if(eventType==='message_created'){
        // Discord→CWで送ったメッセージはDiscordに折り返さない（ループ防止）
        if(isCwMsgFromDiscord(messageId)) {
          cwMsgIdsFromDiscord.delete(String(messageId));
        } else {
          const txt=cwToDiscordText(messageBody);
          if(txt){
            const dids = await sendToDiscordEmbed({
              title: userName,
              description: txt.length>4096?txt.substring(0,4093)+'...':txt,
              color: 0x5cb85c,
              footer: `Chatwork`
            });
            for(const did of dids){
              discordWebhookMsgIds.add(did);
              await dbQuery('INSERT INTO discord_bridge (cw_message_id,discord_message_id,cw_account_id) VALUES ($1,$2,$3)',
                [String(messageId),did,String(accountId)]).catch(()=>{});
            }
          }
        }
      }
    }

    // TOALL
    if(!isDirectChat&&messageBody.toLowerCase().includes('toall')&&!isSenderAdmin&&!(await CW.isBlackExempt(roomId,accountId))){
      await CW.send(roomId,'[info]TOALLを検知したよ！\nフィルターが作動するよ！[/info]');
      const p=new URLSearchParams();
      const ad=currentMembers.filter(m=>m.role==='admin').map(m=>String(m.account_id));
      const me=currentMembers.filter(m=>m.role==='member'&&String(m.account_id)!==String(accountId)).map(m=>String(m.account_id));
      const ro=[...currentMembers.filter(m=>m.role==='readonly').map(m=>String(m.account_id)),String(accountId)];
      if(ad.length) p.append('members_admin_ids',ad.join(','));
      if(me.length) p.append('members_member_ids',me.join(','));
      if(ro.length) p.append('members_readonly_ids',ro.join(','));
      await apiCallLimiter();
      await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}}).catch(()=>{});
      await CW.addBlackList(roomId,accountId);
    }

    // 地雷（LOG_ROOM_IDのみ）
    if(String(roomId)===LOG_ROOM_ID){
      const prob=await CW.getJiraiProb(accountId,isSenderAdmin);
      if(Math.random()<prob){
        const admins=currentMembers.filter(m=>m.role==='admin');
        if(admins.length){
          const ra=admins[Math.floor(Math.random()*admins.length)];
          await CW.send(roomId,`[rp aid=${accountId} to=${roomId}-${messageId}]${userName}ちゃん\n地雷ふんじゃったね…\n[To:${ra.account_id}]${ra.name}に罰ゲームを考えてもらってね！`);
        }
      }
    }

    // 絵文字大量
    if(!isDirectChat){
      const ec=countEmojis(messageBody);
      if(ec>=50&&!isSenderAdmin&&!(await CW.isBlackExempt(roomId,accountId))){
        await CW.send(roomId,`[info]Chatworkの絵文字を${ec}個検知したよ！\nフィルターが作動するよ！[/info]`);
        const p=new URLSearchParams();
        const ad=currentMembers.filter(m=>m.role==='admin').map(m=>String(m.account_id));
        const me=currentMembers.filter(m=>m.role==='member'&&String(m.account_id)!==String(accountId)).map(m=>String(m.account_id));
        const ro=[...currentMembers.filter(m=>m.role==='readonly').map(m=>String(m.account_id)),String(accountId)];
        if(ad.length) p.append('members_admin_ids',ad.join(','));
        if(me.length) p.append('members_member_ids',me.join(','));
        if(ro.length) p.append('members_readonly_ids',ro.join(','));
        await apiCallLimiter();
        await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}}).catch(()=>{});
        await CW.addBlackList(roomId,accountId);
      }
    }

    // ━━ Chatwork コマンド ━━
    const rp = (msg)=>CW.send(roomId,`[rp aid=${accountId} to=${roomId}-${messageId}]${msg}`);
    const adminOnly = async ()=>{ if(!isSenderAdmin){ await rp('管理者しか実行できないコマンドだよ！'); return false; } return true; };

    if(messageBody==='/miaq ') { await rp('Make it a QuoteはDiscordの /miaq コマンドで使えるよ！'); return; }
    if(messageBody.startsWith('/lyric ')){
      const url=messageBody.substring(7).trim();
      if(url&&(url.includes('utaten.com')||url.includes('uta-net.com')||url.includes('atwiki.jp')))
        await rp(await CW.lyrics(url));
      else await rp('つかいかたは /lyric {utaten.com、uta-net.com、またはatwiki.jpのURL} だよ');
      return;
    }
    if(messageBody.startsWith('/song-typing-info ')){
      const sid=messageBody.substring(18).trim();
      await rp(sid?await getSongTypingInfo(sid):'つかいかたは /song-typing-info {曲ID} だよ'); return;
    }
    if(['削除','delete','/del','けして'].some(k=>messageBody.includes(k))){
      const m=messageBody.match(/\[rp aid=(\d+) to=(\d+)-(\d+)\]/);
      if(m){ const tm=await CW.getMessage(roomId,m[3]); if(tm&&String(tm.account.account_id)===BOT_ACCOUNT_ID) await CW.deleteMessage(roomId,m[3]); }
    }
    if(messageBody.startsWith('/alarm ')){
      const mx=messageBody.substring(7).trim().match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})\s+(.+)$/);
      if(!mx){ await rp('使い方: /alarm YYYY-MM-DD HH:MM メッセージ内容'); return; }
      const t=new Date(`${mx[1]}T${mx[2]}:00+09:00`);
      await dbQuery('INSERT INTO alarms (room_id,scheduled_time,message,created_by) VALUES ($1,$2,$3,$4)',[roomId,t,mx[3],accountId]);
      await rp(`アラームを設定したよ！\n${t.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} に「${mx[3]}」を送信するね`); return;
    }
    if(messageBody==='/message-total'){
      const r=await dbQuery('SELECT account_id,message_count FROM total_message_counts WHERE room_id=$1 ORDER BY message_count DESC',[roomId]);
      if(!r.rows.length){ await rp('この部屋の累計発言数はまだないみたい'); return; }
      let msg='[info][title]累計発言数ランキング[/title]\n';
      for(let i=0;i<r.rows.length;i++){
        const n=await CW.nameById(r.rows[i].account_id,currentMembers,roomId);
        msg+=`${i+1}位：${n} ${r.rows[i].message_count}コメ`;
        if(i<r.rows.length-1) msg+='\n[hr]'; msg+='\n';
      }
      msg+=`\n合計：${r.rows.reduce((s,x)=>s+parseInt(x.message_count),0)}コメ[/info]`;
      await rp(msg); return;
    }
    if(messageBody==='おみくじ'){ await rp(`${userName}ちゃん[info][title]おみくじ[/title]おみくじの結果は…\n\n${CW.drawOmikuji()}\n\nだよっ！[/info]`); }
    // おみくじXX連（大凶99%版）
    {
      const m10=messageBody.match(/^おみくじ(\d+)連$/);
      if(m10){
        const n=Math.min(parseInt(m10[1]),10000);
        if(n>=1){
          const rs=Array.from({length:n},()=>CW.drawOmikuji());
          await rp(`${userName}ちゃん[info][title]おみくじ${n}連[/title]おみくじ${n}連の結果は…\n\n${CW.summarizeOmikuji(rs)}\n\nだよっ！[/info]`);
        }
      }
    }
    if(messageBody==='/normal-omikuji'){ await rp(`${userName}ちゃん[info][title]普通のおみくじ[/title]おみくじの結果は…\n\n${CW.drawNormalOmikuji()}\n\nだよっ！[/info]`); }
    // /normal-omikuji-XX（普通のおみくじXX連）
    {
      const mn=messageBody.match(/^\/normal-omikuji-(\d+)$/);
      if(mn){
        const n=Math.min(parseInt(mn[1]),10000);
        if(n>=1){
          const rs=Array.from({length:n},()=>CW.drawNormalOmikuji());
          await rp(`${userName}ちゃん[info][title]普通のおみくじ${n}連[/title]普通のおみくじ${n}連の結果は…\n\n${CW.summarizeOmikuji(rs)}\n\nだよっ！[/info]`);
        }
      }
    }
    if(messageBody==='/yes-or-no'){ await rp(`${userName}ちゃん\n答えは「${await CW.yesOrNo()}」だよっ！`); }
    if(messageBody.startsWith('/wiki ')){ const t=messageBody.substring(6).trim(); await rp(t?`${userName}ちゃん\nWikipediaの検索結果だよっ！\n\n${await CW.wikipedia(t)}`:'つかいかたは /wiki 検索ワード だよ'); return; }
    if(messageBody.startsWith('/info ')&&INFO_API_TOKEN){
      const tid=messageBody.substring(6).trim();
      if(!(isDirectChat||isSenderAdmin)){ await rp('このコマンドは管理者だけが使えるよ'); return; }
      const ri=await CW.roomInfoWithToken(tid,INFO_API_TOKEN);
      if(ri.error){ await rp(ri.error==='not_found'?'存在しないルームかも。':'ルーム情報持ってくるのに失敗しちゃった。'); return; }
      const ms=await CW.membersWithToken(tid,INFO_API_TOKEN);
      if(!ms.some(m=>String(m.account_id)===YUYUYU_ACCOUNT_ID)){ await rp('ますたーが参加してないかも。'); return; }
      const ip=ri.icon_path||''; const il=ip?(ip.startsWith('http')?ip:`https://appdata.chatwork.com${ip}`):'なし';
      await rp(`${userName}ちゃん\n[info][title]${ri.name}の情報だよっ！[/title]部屋名：${ri.name}\nメンバー数：${ms.length}人\n管理者数：${ms.filter(m=>m.role==='admin').length}人\nルームID：${tid}\nファイル数：${ri.file_num||0}\nメッセージ数：${ri.message_num||0}\nアイコン：${il}\n管理者一覧：${ms.filter(m=>m.role==='admin').map(m=>m.name).join(', ')||'なし'}[/info]`); return;
    }
    if(messageBody.startsWith('/scratch-user ')){ const u=messageBody.substring(14).trim(); await rp(u?`${userName}ちゃん\n${await CW.scratchUser(u)}`:'つかいかたは /scratch-user ユーザー名 だよ'); return; }
    if(messageBody.startsWith('/scratch-project ')){ const id=messageBody.substring(17).trim(); await rp(id?`${userName}ちゃん\n${await CW.scratchProject(id)}`:'つかいかたは /scratch-project プロジェクトID だよ'); return; }
    if(messageBody==='/blacklist'){
      if(!await adminOnly()) return;
      const r=await dbQuery('SELECT account_id FROM black_list WHERE room_id=$1 ORDER BY account_id',[roomId]);
      if(!r.rows.length){ await rp('ブラックリストは空だよ'); return; }
      let t=''; for(const row of r.rows) t+=`・[picon:${row.account_id}]${await CW.nameById(row.account_id,currentMembers,roomId)}\n`;
      await rp(`${userName}ちゃん\n[info][title]ブラックリスト[/title]\n${t}[/info]`); return;
    }
    if(messageBody.startsWith('/blacklist-add ')){
      if(!await adminOnly()) return;
      const ids=messageBody.substring(15).trim().split(/\s+/).filter(Boolean);
      const added=[]; for(const id of ids){ await CW.addBlackList(roomId,id); added.push(`[picon:${id}]${await CW.nameById(id,currentMembers,roomId)}`); }
      await rp(`${added.join('、')}をブラックリストに追加したよ`); return;
    }
    if(messageBody.startsWith('/blacklist-del ')){
      if(!await adminOnly()) return;
      const ids=messageBody.substring(15).trim().split(/\s+/).filter(Boolean);
      const del=[]; for(const id of ids){ await dbQuery('DELETE FROM black_list WHERE room_id=$1 AND account_id=$2',[roomId,id]); del.push(`[picon:${id}]${await CW.nameById(id,currentMembers,roomId)}`); }
      await rp(`${del.join('、')}をブラックリストから削除したよ`); return;
    }
    if(messageBody==='/blacklist-exempt-list'){
      if(!await adminOnly()) return;
      const r=await dbQuery('SELECT account_id FROM black_list_exempt WHERE room_id=$1 ORDER BY account_id',[String(roomId)]);
      if(!r.rows.length){ await rp('ブラックリスト判定の除外ユーザーはいないよ'); return; }
      let t=''; for(const row of r.rows) t+=`・[picon:${row.account_id}]${await CW.nameById(row.account_id,currentMembers,roomId)}\n`;
      await rp(`${userName}ちゃん\n[info][title]ブラックリスト判定の除外ユーザー[/title]\n${t}[/info]`); return;
    }
    if(messageBody.startsWith('/blacklist-exempt-del ')){
      if(!await adminOnly()) return;
      const ids=messageBody.substring(22).trim().split(/[\s,，、]+/).filter(x=>/^\d+$/.test(x));
      if(!ids.length){ await rp('使い方: /blacklist-exempt-del {アカウントID}...'); return; }
      const del=[]; for(const id of ids){ const r=await dbQuery('DELETE FROM black_list_exempt WHERE room_id=$1 AND account_id=$2 RETURNING account_id',[String(roomId),id]); if(r.rowCount) del.push(`[picon:${id}]${await CW.nameById(id,currentMembers,roomId)}`); }
      await rp(del.length?`${del.join('、')}をブラックリスト判定の除外から外したよ`:'指定したユーザーは除外されていなかったよ'); return;
    }
    if(messageBody.startsWith('/blacklist-exempt ')){
      if(!await adminOnly()) return;
      const ids=messageBody.substring(18).trim().split(/[\s,，、]+/).filter(x=>/^\d+$/.test(x));
      if(!ids.length){ await rp('使い方: /blacklist-exempt {アカウントID}...'); return; }
      const added=[]; for(const id of ids){ await dbQuery('INSERT INTO black_list_exempt (room_id,account_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[String(roomId),id]); added.push(`[picon:${id}]${await CW.nameById(id,currentMembers,roomId)}`); }
      await rp(`${added.join('、')}をブラックリスト判定から除外したよ\n（NGワード・TOALL・絵文字大量での自動追加と、入室時の閲覧のみ強制が対象外になるよ）`); return;
    }
    if(messageBody==='/today'){
      const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
      let msg=`[info][title]今日の情報だよ[/title]今日は${jst.toLocaleDateString('ja-JP',{year:'numeric',month:'long',day:'numeric'})}だよっ！`;
      const ev=await getTodaysEvents();
      if(ev.length) ev.forEach(e=>{ msg+=`\n今日は${e}だよっ！`; }); else msg+='\n今日は特に登録されたイベントはないみたい。';
      await rp(`${userName}ちゃん\n\n${msg}[/info]`);
    }
    if(!isDirectChat&&messageBody==='/member'){
      if(currentMembers.length){ let r='[info][title]メンバー一覧[/title]\n'; currentMembers.forEach(m=>{r+=`・${m.name} (${m.role})\n`;}); await CW.send(roomId,r+'[/info]'); }
    }
    if(!isDirectChat&&messageBody==='/member-name'){
      if(currentMembers.length) await CW.send(roomId,`[info][title]メンバー名一覧[/title]\n${currentMembers.slice().sort((a,b)=>a.account_id-b.account_id).map(m=>m.name).join('\n')}[/info]`);
    }
    if(!isDirectChat&&messageBody==='/info'){
      const ri=await CW.roomInfo(roomId); if(!ri) return;
      const ip=ri.icon_path||''; const il=ip?(ip.startsWith('http')?ip:`https://appdata.chatwork.com${ip}`):'なし';
      await CW.send(roomId,`[info][title]この部屋の情報だよ[/title]部屋名：${ri.name}\nメンバー数：${currentMembers.length}人\n管理者数：${currentMembers.filter(m=>m.role==='admin').length}人\nルームID：${roomId}\nファイル数：${ri.file_num||0}\nメッセージ数：${ri.message_num||0}\nアイコン：${il}\n管理者一覧：${currentMembers.filter(m=>m.role==='admin').map(m=>m.name).join(', ')||'なし'}[/info]`); return;
    }
    if(messageBody==='/romera'){ const d=await getTodayCounts(roomId); await CW.send(roomId,await buildRankingMsg('メッセージ数ランキングだよ',d,currentMembers,roomId)); }
    if(messageBody==='/points'){
      const r=await dbQuery('SELECT point FROM points WHERE room_id=$1 AND account_id=$2',[roomId,accountId]);
      await rp(`${userName}ちゃんの現在のポイントは ${r.rowCount>0?r.rows[0].point:0}pt だよ！`); return;
    }
    if(messageBody==='/points-all'){
      const r=await dbQuery('SELECT account_id,point FROM points WHERE room_id=$1 ORDER BY point DESC',[roomId]);
      if(!r.rowCount){ await rp('まだポイントを持ってる人がいないみたい'); return; }
      let msg='[info][title]ポイントランキング[/title]\n';
      for(let i=0;i<r.rows.length;i++){ const n=await CW.nameById(r.rows[i].account_id,currentMembers,roomId); msg+=`${i+1}位：[picon:${r.rows[i].account_id}]${n} ${r.rows[i].point}pt`; if(i<r.rows.length-1) msg+='\n[hr]'; msg+='\n'; }
      await rp(msg+'[/info]'); return;
    }
    if(messageBody.startsWith('/send ')){
      const [tid,pts]=messageBody.substring(6).trim().split(/\s+/); const sp=parseInt(pts);
      if(!tid||isNaN(sp)||sp<=0){ await rp('つかいかたは /send {ユーザーID} {ポイント} だよ'); return; }
      const my=await dbQuery('SELECT point FROM points WHERE room_id=$1 AND account_id=$2',[roomId,accountId]);
      const mp=my.rowCount>0?parseInt(my.rows[0].point):0;
      if(mp<sp){ await rp(`ポイントが足りないよ！今持ってるのは ${mp}pt だよ`); return; }
      await dbQuery(`UPDATE points SET point=point-$1 WHERE room_id=$2 AND account_id=$3`,[sp,roomId,accountId]);
      await dbQuery(`INSERT INTO points (room_id,account_id,point) VALUES ($1,$2,$3) ON CONFLICT (room_id,account_id) DO UPDATE SET point=points.point+$3,updated_at=NOW()`,[roomId,tid,sp]);
      await rp(`[picon:${tid}]${await CW.nameById(tid,currentMembers,roomId)}に ${sp}pt 送ったよ！`); return;
    }
    if(messageBody.startsWith('/point-add ')){
      if(!['10911090','9553691'].includes(String(accountId))){ await rp('このコマンドは使えないよ！'); return; }
      const [tid,pts]=messageBody.substring(11).trim().split(/\s+/); const ap=parseInt(pts);
      if(!tid||isNaN(ap)||ap<=0) return;
      await dbQuery(`INSERT INTO points (room_id,account_id,point) VALUES ($1,$2,$3) ON CONFLICT (room_id,account_id) DO UPDATE SET point=points.point+$3,updated_at=NOW()`,[roomId,tid,ap]);
      await rp(`[picon:${tid}]${await CW.nameById(tid,currentMembers,roomId)}に ${ap}pt 追加したよ！`); return;
    }
    if(messageBody.startsWith('/point-del ')){
      if(!['10911090','9553691'].includes(String(accountId))){ await rp('このコマンドは使えないよ！'); return; }
      const [tid,pts]=messageBody.substring(11).trim().split(/\s+/); const dp=parseInt(pts);
      if(!tid||isNaN(dp)||dp<=0) return;
      await dbQuery(`INSERT INTO points (room_id,account_id,point) VALUES ($1,$2,0) ON CONFLICT (room_id,account_id) DO UPDATE SET point=GREATEST(points.point-$3,0),updated_at=NOW()`,[roomId,tid,dp]);
      await rp(`[picon:${tid}]${await CW.nameById(tid,currentMembers,roomId)}から ${dp}pt 削除したよ！`); return;
    }
    if(messageBody.startsWith('/fever ')){
      if(!await adminOnly()) return;
      const a=messageBody.substring(7).trim(); const mm=a.match(/^(\d+)m$/),hm=a.match(/^(\d+)h$/);
      let s=mm?parseInt(mm[1])*60:hm?parseInt(hm[1])*3600:0;
      if(s<=0||s>10800){ await rp('時間の指定がおかしいよ！5分なら 5m、3時間なら 3h（最大3時間）'); return; }
      const ea=new Date(Date.now()+s*1000);
      await dbQuery(`INSERT INTO fever (room_id,ends_at) VALUES ($1,$2) ON CONFLICT (room_id) DO UPDATE SET ends_at=$2`,[roomId,ea]);
      await rp(`フィーバータイム開始！${ea.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})} まで獲得ポイント10倍だよっ！`); return;
    }
    if(messageBody.startsWith('/ng ')){
      if(!await adminOnly()) return;
      const raw=messageBody.substring(4).trim(); if(!raw) return;
      const words=raw.split(/[\s,，、]+/).map(w=>w.trim()).filter(Boolean);
      let added=[], skipped=[];
      for(const w of words){
        const r=await dbQuery('INSERT INTO ng_words (room_id,word) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING word',[roomId,w]);
        r.rowCount>0 ? added.push(w) : skipped.push(w);
      }
      const msg=[];
      if(added.length) msg.push(`「${added.join('」「')}」をNGワードに登録したよ！`);
      if(skipped.length) msg.push(`「${skipped.join('」「')}」は既に登録済みだよ`);
      await rp(msg.join('\n')); return;
    }
    if(messageBody.startsWith('/ok ')){
      if(!await adminOnly()) return;
      const raw=messageBody.substring(4).trim(); if(!raw) return;
      const words=raw.split(/[\s,，、]+/).map(w=>w.trim()).filter(Boolean);
      let deleted=[], notFound=[];
      for(const w of words){
        const r=await dbQuery('DELETE FROM ng_words WHERE room_id=$1 AND word=$2 RETURNING word',[roomId,w]);
        r.rowCount>0 ? deleted.push(w) : notFound.push(w);
      }
      const msg=[];
      if(deleted.length) msg.push(`「${deleted.join('」「')}」をNGワードから削除したよ！`);
      if(notFound.length) msg.push(`「${notFound.join('」「')}」は登録されていなかったよ`);
      await rp(msg.join('\n')); return;
    }
    if(messageBody==='/ng-check'){
      if(!await adminOnly()) return;
      const r=await dbQuery('SELECT word FROM ng_words WHERE room_id=$1 ORDER BY created_at',[roomId]);
      if(!r.rowCount){ await rp('NGワードはまだ登録されてないよ'); return; }
      await rp(`[info][title]NGワード一覧[/title]\n${r.rows.map(x=>`・${x.word}`).join('\n')}[/info]`); return;
    }
    if(messageBody==='/komekasegi'){
      const ms=['コメ稼ぎだよっ！','過疎だね…','静かすぎて風の音が聞こえる気がした','みんな寝落ちしちゃった？','ここって無人島かな？','今日も平和だね','誰か生きてるかな','砂漠のオアシス状態','コメントが凍結してる…','しーん……'];
      for(let i=0;i<10;i++){ await CW.send(roomId,ms[Math.floor(Math.random()*ms.length)]); if(i<9) await new Promise(r=>setTimeout(r,1000)); }
    }
    if(!isDirectChat&&messageBody.startsWith('/kick ')&&isSenderAdmin){
      const ids=messageBody.substring(6).trim().split(/\s+/).filter(Boolean); const kicked=[];
      for(const tid of ids){
        const fm=await CW.members(roomId); const tgt=fm.find(m=>String(m.account_id)===tid); if(!tgt) continue;
        const ad=fm.filter(m=>m.role==='admin'&&String(m.account_id)!==tid).map(m=>String(m.account_id)); if(!ad.length) continue;
        const me=fm.filter(m=>m.role==='member'&&String(m.account_id)!==tid).map(m=>String(m.account_id));
        const ro=fm.filter(m=>m.role==='readonly'&&String(m.account_id)!==tid).map(m=>String(m.account_id));
        const p=new URLSearchParams(); if(ad.length) p.append('members_admin_ids',ad.join(',')); if(me.length) p.append('members_member_ids',me.join(',')); if(ro.length) p.append('members_readonly_ids',ro.join(','));
        await apiCallLimiter(); await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}}).catch(()=>{});
        kicked.push(`[picon:${tid}]${await CW.nameById(tid,fm,roomId)}`);
      }
      if(kicked.length) await CW.send(roomId,`${kicked.join('、')}をキックしたよっ！`); return;
    }
    if(!isDirectChat&&messageBody.startsWith('/mute ')&&isSenderAdmin){
      const ids=messageBody.substring(6).trim().split(/\s+/).filter(Boolean); const muted=[];
      for(const tid of ids){
        const fm=await CW.members(roomId); const tgt=fm.find(m=>String(m.account_id)===tid); if(!tgt||tgt.role==='readonly') continue;
        const ad=fm.filter(m=>m.role==='admin'&&String(m.account_id)!==tid).map(m=>String(m.account_id)); if(!ad.length) continue;
        const me=fm.filter(m=>m.role==='member'&&String(m.account_id)!==tid).map(m=>String(m.account_id));
        const ro=[...fm.filter(m=>m.role==='readonly').map(m=>String(m.account_id)),tid];
        const p=new URLSearchParams(); if(ad.length) p.append('members_admin_ids',ad.join(',')); if(me.length) p.append('members_member_ids',me.join(',')); if(ro.length) p.append('members_readonly_ids',ro.join(','));
        await apiCallLimiter(); await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}}).catch(()=>{});
        await CW.addBlackList(roomId,tid); muted.push(`[picon:${tid}]${await CW.nameById(tid,fm,roomId)}`);
      }
      if(muted.length) await CW.send(roomId,`${muted.join('、')}を閲覧のみにしたよっ！`); return;
    }
    if(!isDirectChat&&messageBody==='/disself'){
      const cu=currentMembers.find(m=>m.account_id===accountId); if(!cu) return;
      const ad=currentMembers.filter(m=>m.role==='admin'&&m.account_id!==accountId).map(m=>m.account_id);
      const me=currentMembers.filter(m=>m.role==='member'&&(cu.role==='admin'||m.account_id!==accountId)).map(m=>m.account_id);
      const ro=currentMembers.filter(m=>m.role==='readonly').map(m=>m.account_id);
      if(cu.role==='admin') me.push(accountId);
      else if(cu.role==='member') ro.push(accountId);
      const p=new URLSearchParams(); if(ad.length) p.append('members_admin_ids',ad.join(',')); if(me.length) p.append('members_member_ids',me.join(',')); if(ro.length) p.append('members_readonly_ids',ro.join(','));
      await apiCallLimiter(); await axios.put(`https://api.chatwork.com/v2/rooms/${roomId}/members`,p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}}).catch(()=>{}); return;
    }
    if(messageBody==='/jirai-test'){
      if(!await adminOnly()) return;
      const t=await loadJiraiToggles(); const p=await CW.getJiraiProb(accountId,isSenderAdmin);
      await rp(`地雷テスト\n現在の確率: ${(p*100).toFixed(2)}%\nルームID: ${roomId}\nLOG_ROOM_ID: ${LOG_ROOM_ID}\n一致: ${String(roomId)===LOG_ROOM_ID}\nアカウントID: ${accountId}\n管理者: ${isSenderAdmin}\n\nトグル:\ngakusei:${t.gakusei} nyanko_a:${t.nyanko_a} milk:${t.milk} admin:${t.admin} yuyuyu:${t.yuyuyu}`); return;
    }
    if(messageBody==='/jirai-force'){
      if(!await adminOnly()) return;
      const admins=currentMembers.filter(m=>m.role==='admin');
      if(admins.length){ const ra=admins[Math.floor(Math.random()*admins.length)]; await rp(`${userName}ちゃん\n地雷ふんじゃったね…\n[To:${ra.account_id}]${ra.name}に罰ゲームを考えてもらってね！（強制発動テスト）`); } return;
    }
    for(const [tn,label,prob] of [['gakusei','学生の確率UP','25%'],['nyanko_a','nyanko_aの確率UP','100%'],['milk','牛乳の確率UP','50%'],['admin','管理者の確率UP','25%'],['yuyuyu','ゆゆゆの確率UP','75%']]){
      if(messageBody===`/${tn}`){
        if(!await adminOnly()) return;
        const t=await loadJiraiToggles(); const ns=!t[tn]; await saveJiraiToggle(tn,ns);
        await CW.send(roomId,ns?`${label}がONになりました。(確率：${prob})`:`${label}がOFFになりました。`); return;
      }
    }
    if(messageBody.startsWith('/youtube-notice ')){
      if(!await adminOnly()) return;
      const ytChId = messageBody.substring(16).trim();
      if(!ytChId.startsWith('UC')){ await rp('チャンネルIDはUCから始まる形式で入力してね'); return; }
      if(!BOT_BASE_URL){ await rp('BOT_BASE_URL環境変数が未設定だよ'); return; }
      // 既存チェック（同じチャンネル×このCWルーム）
      const existing = await dbQuery(
        'SELECT 1 FROM youtube_subscriptions WHERE channel_id=$1 AND platform=$2 AND destination_id=$3',
        [ytChId, 'cw', roomId]);
      if(existing.rowCount > 0){ await rp(`このYouTubeチャンネルは既にこのルームに登録済みだよ`); return; }
      // DBに登録
      const ytChName = await fetchYoutubeChannelName(ytChId);
      const alreadySubed = await dbQuery('SELECT 1 FROM youtube_subscriptions WHERE channel_id=$1', [ytChId]);
      await dbQuery('INSERT INTO youtube_subscriptions (channel_id, platform, destination_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
        [ytChId, 'cw', roomId]);
      let websubOk = true;
      if(!alreadySubed.rowCount) websubOk = await subscribeYoutube(ytChId);
      const note = websubOk ? '' : '\n⚠️ WebSub購読リクエストの送信に失敗したよ。1分後に自動リトライするよ';
      await rp(`${ytChName} の動画通知をこのルームに設定したよ！${note}`); return;
    }

    if(messageBody.startsWith('/event ')){
      const parts=messageBody.substring(7).trim().split(/\s+/);
      const sub=parts[0];
      if(sub==='add'){
        if(!await adminOnly()) return;
        const date=parts[1],content=parts.slice(2).join(' ');
        if(!date||!content||!/^\d{2}-\d{2}$/.test(date)){ await rp('使い方: /event add MM-DD 内容'); return; }
        await dbQuery('INSERT INTO events (event_date,content) VALUES ($1,$2) ON CONFLICT DO NOTHING',[date,content]);
        await rp(`**${date}** に「${content}」を登録したよ！`); return;
      }
      if(sub==='list'){
        const date=parts[1]||(() => { const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'})); return `${String(jst.getMonth()+1).padStart(2,'0')}-${String(jst.getDate()).padStart(2,'0')}`; })();
        const r=await dbQuery('SELECT id,content FROM events WHERE event_date=$1 ORDER BY created_at',[date]);
        if(!r.rows.length){ await rp(`${date} にイベントはないよ`); return; }
        await rp(`[info][title]${date} のイベント[/title]\n${r.rows.map(row=>`ID:${row.id} ${row.content}`).join('\n')}[/info]`); return;
      }
      if(sub==='del'){
        if(!await adminOnly()) return;
        const id=parseInt(parts[1]);
        if(isNaN(id)){ await rp('使い方: /event del {ID}'); return; }
        const r=await dbQuery('DELETE FROM events WHERE id=$1 RETURNING event_date,content',[id]);
        if(!r.rows.length){ await rp(`ID:${id} のイベントは見つからなかったよ`); return; }
        await rp(`「${r.rows[0].content}」（${r.rows[0].event_date}）を削除したよ`); return;
      }
      await rp('使い方: /event add MM-DD 内容 / /event list [MM-DD] / /event del {ID}'); return;
    }
    if(messageBody==='/help'){
      const common='[info][title]コマンド一覧だよっ！[/title]/help - このヘルプを表示\n[hr]/today - 今日の日付とイベント\n[hr]/test - あなたとこの部屋の情報\n[hr]/info - この部屋の情報\n[hr]/member - メンバー一覧\n[hr]/member-name - メンバー名一覧\n[hr]/romera - 今日のメッセージ数ランキング\n[hr]/message-total - 累計発言数ランキング\n[hr]/points - 自分のポイントを確認\n[hr]/points-all - 全員のポイントランキング\n[hr]/send {ID} {pt} - ポイントを送る\n[hr]/yes-or-no - yes/noをランダム回答\n[hr]/wiki 検索ワード - Wikipedia検索\n[hr]/lyric URL - 歌詞を取得\n[hr]/song-typing-info 曲ID - 歌詞タイピング情報\n[hr]/alarm YYYY-MM-DD HH:MM メッセージ - アラーム設定\n[hr]/scratch-user ユーザー名 - Scratchユーザー情報\n[hr]/scratch-project プロジェクトID - Scratch作品情報\n[hr]/event add MM-DD 内容 - イベント登録\n[hr]/event list [MM-DD] - イベント一覧\n[hr]/event del {ID} - イベント削除\n[hr]/komekasegi - 過疎対策コメ連打\n[hr]/disself - 自分の権限を下げる\n[hr]/normal-omikuji - 普通のおみくじ\n[hr]おみくじ / おみくじXX連 / /yes-or-no - 運試し[/info]';
      const admin=isSenderAdmin?'\n[info][title]管理者専用コマンドだよっ！[/title]/info {ルームID} - 別ルームの情報を取得\n[hr]/kick {ID}... - キック\n[hr]/mute {ID}... - 閲覧のみに変更\n[hr]/blacklist - ブラックリスト確認\n[hr]/blacklist-add {ID}... - ブラックリストに追加\n[hr]/blacklist-del {ID}... - ブラックリストから削除\n[hr]/blacklist-exempt {ID}... - ブラックリスト判定から除外\n[hr]/blacklist-exempt-del {ID}... - 除外を解除\n[hr]/blacklist-exempt-list - 除外ユーザー一覧\n[hr]/fever {時間} - フィーバータイム（例: 5m, 1h）\n[hr]/ng {言葉1} {言葉2}... - NGワード登録（スペース・カンマ区切りで複数可）\n[hr]/ok {言葉1} {言葉2}... - NGワード削除（スペース・カンマ区切りで複数可）\n[hr]/ng-check - NGワード一覧[/info]':'';
      await rp(`${userName}ちゃん\n${common}${admin}`); return;
    }
    const responses={'はんせい':`[To:10911090] はんせい\n${userName}に呼ばれてるよっ！`,'ゆゆゆ':`[To:10911090] ゆゆゆ\n${userName}に呼ばれてるよっ！`,'古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'古古古古古古古古古古古古古古古古古古古古米':`[To:10870480] 男の娘\n${userName}に呼ばれてるよっ！`,'学生':`[To:11086798] かわいこちゃん\n${userName}に呼ばれてるよっ！`,'みおん':'はーい！','いろいろあぷり':'https://shiratama-kotone.github.io/any-app/\nどーぞ！','喘いでください湊音様':'そう簡単に喘ぐとでも思った？残念！ぼくは喘ぎません...っ♡///','おやすみ':'おやすみ！','おはよう':'おはよう！','プロセカやってくる':'がんばれ！','せっ':'くす','精':'子','114':'514','ちん':'ちんㅤ','富士山':'3776m!','TOALL':'[toall...するわけないじゃん！','botのコードください':'https://github.com/shiratama-kotone/cw-bot\nどーぞ！','1+1=':'1!','トイレいってくる':'漏らさないでねっ！','6':'9','Git':'hub'};
    if(responses[messageBody]) await CW.send(roomId,responses[messageBody]);
    if(messageBody==='/test'){
      const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
      const ri=await CW.roomInfo(roomId);
      await rp(`[info][title]あなたの情報だよっ！[/title]ユーザーID：${accountId}\nユーザー名：${userName}\nルームID：${roomId}\nルーム名：${ri?ri.name:'取得失敗'}\nメッセージID：${messageId}\n時間：${jst.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}[/info]`);
    }
  } catch(e){ console.error('[WebHook] 処理エラー:',e.message); }
}

// ============================================================
// 歌詞タイピング情報
// ============================================================
async function getSongTypingInfo(songId) {
  try {
    const res=await axios.get('https://shiratama-kotone.github.io/typing-game/song-typing/lyrics-data.js',{timeout:10000});
    const mx=res.data.match(/(?:const|var|let)\s+lyricsData\s*=\s*(\[[\s\S]*\])\s*;/);
    if(!mx) return '歌詞データの解析に失敗しちゃった';
    let data; try{ data=(new Function(`return ${mx[1]};`))(); } catch{ return '歌詞データの解析に失敗しちゃった'; }
    const songs=data.filter(s=>s.id===songId);
    if(!songs.length) return `曲ID「${songId}」が見つからなかったよ`;
    const results=[];
    for(const song of songs){
      let total=0; song.lyrics.forEach(l=>{total+=l.kana.length;});
      let dur='取得失敗';
      try{ const yr=await axios.get(`https://www.youtube.com/watch?v=${song.youtubeId}`,{timeout:5000}); const dm=yr.data.match(/"lengthSeconds":"(\d+)"/); if(dm){ const s=parseInt(dm[1]); dur=`${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`; } } catch{}
      let avg='計算中...';
      if(dur!=='取得失敗'){ const [m,s]=dur.split(':').map(Number); avg=`${(total/(m*60+s)).toFixed(2)}打/秒`; }
      results.push(`[info][title]${song.title}の歌詞タイピング情報[/title]総打数：${total}\n曲の長さ：${dur}\n必要平均タイプ速度：${avg}\nライン数：${song.lyrics.length}[/info]`);
    }
    return results.join('\n');
  } catch(e){ return `エラーが発生しちゃった: ${e.message}`; }
}

// ============================================================
// Express.js
// ============================================================
app.use(express.json());
app.use(express.urlencoded({extended:true}));

// ============================================================
// ダッシュボード: Discordログイン（OAuth2）と権限確認、ダッシュボードAPI
// ============================================================
const crypto = require('crypto');
const SESSION_DAYS = 7;
// 環境変数の前後の空白・改行・引用符（コピー時に入りがち）を取り除いて読む
function envTrim(name){ return String(process.env[name]||'').trim().replace(/^["']+|["']+$/g,'').trim(); }
function dashBaseUrl(){ return envTrim('BOT_BASE_URL').replace(/\/+$/,''); }
function dashClientSecret(){ return envTrim('DISCORD_CLIENT_SECRET'); }
function oauthConfigured(){ return !!dashClientSecret(); }
function dashSecret(){
  return envTrim('SESSION_SECRET') || crypto.createHash('sha256').update('dashboard:'+dashClientSecret()).digest('hex');
}
function dashClientId(){ return envTrim('DISCORD_CLIENT_ID') || discordClient?.user?.id || ''; }
function dashRedirectUri(){ return envTrim('DISCORD_REDIRECT_URI') || dashBaseUrl()+'/auth/discord/callback'; }

// invalid_client（Client ID と Client Secret の不一致）の原因を、秘密の値を出さずに推測する
function diagnoseClientAuth(){
  const secret = dashClientSecret(), hints = [];
  if(!secret) hints.push('DISCORD_CLIENT_SECRET が空です');
  if(typeof DISCORD_BOT_TOKEN==='string' && DISCORD_BOT_TOKEN && secret===DISCORD_BOT_TOKEN.trim()) hints.push('DISCORD_CLIENT_SECRET に bot のトークンが入っています（Developer Portal の OAuth2 にある Client Secret を入れてください）');
  else if(secret && secret.length>40) hints.push(`DISCORD_CLIENT_SECRET が長すぎます（${secret.length}文字。Client Secret は通常32文字なので、bot のトークンではありませんか？）`);
  else if(secret && secret.length<20) hints.push(`DISCORD_CLIENT_SECRET が短すぎます（${secret.length}文字。コピー漏れの可能性があります）`);
  const rawSecret = String(process.env.DISCORD_CLIENT_SECRET||'');
  if(rawSecret!==secret) hints.push('DISCORD_CLIENT_SECRET の前後に空白・改行・引用符が付いていました（自動で取り除いて試しています）');
  const envId = envTrim('DISCORD_CLIENT_ID');
  if(envId && discordClient?.user?.id && envId!==discordClient.user.id) hints.push(`DISCORD_CLIENT_ID(${envId}) が bot のID(${discordClient.user.id}) と違います。Client Secret が同じアプリのものか確認してください`);
  return {clientId:dashClientId(), secretLength:secret.length, hints};
}

// 署名付きCookie（サーバーを再起動してもログインが切れない）
function signPayload(obj){
  const body = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256',dashSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}
function verifyPayload(token){
  if(typeof token!=='string') return null;
  const i = token.lastIndexOf('.'); if(i<1) return null;
  const body = token.slice(0,i), sig = token.slice(i+1);
  const expect = crypto.createHmac('sha256',dashSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if(a.length!==b.length || !crypto.timingSafeEqual(a,b)) return null;
  try{
    const o = JSON.parse(Buffer.from(body,'base64url').toString('utf8'));
    return (o && o.exp && o.exp>Date.now()) ? o : null;
  }catch{ return null; }
}
function parseCookies(req){
  const out = {};
  for(const part of String(req.headers.cookie||'').split(';')){
    const i = part.indexOf('='); if(i<0) continue;
    try{ out[part.slice(0,i).trim()] = decodeURIComponent(part.slice(i+1).trim()); }catch{}
  }
  return out;
}
function setCookie(res,name,value,maxAgeSec){
  const parts = [`${name}=${encodeURIComponent(value)}`,'Path=/','HttpOnly','SameSite=Lax',`Max-Age=${maxAgeSec}`];
  if(dashBaseUrl().startsWith('https://')) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie',[...(prev?(Array.isArray(prev)?prev:[prev]):[]), parts.join('; ')]);
}
function getSession(req){ return verifyPayload(parseCookies(req).session); }
// ログイン後の戻り先は自サイト内のパスだけ許可（オープンリダイレクト対策）
function safeNext(n){ return (typeof n==='string' && /^\/(?!\/)[^\s\\]*$/.test(n)) ? n : '/dashboard'; }
function sameOriginRequest(req){
  if(req.method==='GET'||req.method==='HEAD'||req.method==='OPTIONS') return true;
  const origin = req.headers.origin;
  if(!origin) return true;
  try{ return new URL(origin).host === req.headers.host; }catch{ return false; }
}

// botの持ち主（環境変数 OWNER_DISCORD_IDS / YUYUYU_DISCORD_ID と、Discordアプリの所有者・チームメンバー）
let ownerCache = {ids:null, at:0};
async function getOwnerIds(){
  if(ownerCache.ids && Date.now()-ownerCache.at < 10*60*1000) return ownerCache.ids;
  const ids = new Set();
  for(const v of [process.env.OWNER_DISCORD_IDS, process.env.YUYUYU_DISCORD_ID]) for(const x of String(v||'').split(',')){ if(x.trim()) ids.add(x.trim()); }
  try{
    const a = discordClient?.application;
    if(a){
      if(!a.owner) await a.fetch();
      const o = a.owner;
      if(o?.members) for(const id of o.members.keys()) ids.add(id);
      else if(o?.id) ids.add(o.id);
    }
  }catch(e){ console.error('[Dashboard] 持ち主の取得エラー:', e.message); }
  ownerCache = {ids, at:Date.now()};
  return ids;
}
async function isOwnerUser(uid){ return (await getOwnerIds()).has(uid); }
// そのサーバーの管理者か（サーバー管理 または 管理者 権限）。権限は毎回その場で確認する
async function canManageGuild(uid, guild){
  if(await isOwnerUser(uid)) return true;
  const m = await guild.members.fetch(uid).catch(()=>null);
  return !!m && (m.permissions.has(PermissionFlagsBits.Administrator) || m.permissions.has(PermissionFlagsBits.ManageGuild));
}
async function userAdminGuilds(uid){
  if(!discordClient) return [];
  const list = [];
  for(const g of discordClient.guilds.cache.values()){ if(await canManageGuild(uid,g)) list.push(g); }
  return list;
}

function needLoginPage(req,res,next){
  if(!oauthConfigured()) return res.status(503).send('ログインが設定されていないよ（環境変数 DISCORD_CLIENT_SECRET を設定してね）');
  const s = getSession(req);
  if(!s) return res.redirect('/login?next='+encodeURIComponent(req.originalUrl));
  req.user = s; next();
}
function needLoginApi(req,res,next){
  const s = getSession(req);
  if(!s) return res.status(401).json({status:'error',message:'ログインが必要です'});
  if(!sameOriginRequest(req)) return res.status(403).json({status:'error',message:'不正なリクエストです'});
  req.user = s; next();
}

// ---- ログイン ----
app.get('/login',(req,res)=>{
  if(!oauthConfigured()) return res.status(503).send('ログインが設定されていないよ（環境変数 DISCORD_CLIENT_SECRET を設定してね）');
  const next = safeNext(req.query.next);
  // Cookieはドメインごとなので、ログインは必ずBOT_BASE_URLのドメインで始める
  const base = dashBaseUrl();
  if(base){ try{ if(new URL(base).host !== req.headers.host) return res.redirect(base+'/login?next='+encodeURIComponent(next)); }catch{} }
  const state = crypto.randomBytes(16).toString('hex');
  setCookie(res,'oauth_state',signPayload({state,next,exp:Date.now()+10*60*1000}),600);
  res.redirect('https://discord.com/oauth2/authorize?'+new URLSearchParams({
    client_id:dashClientId(), redirect_uri:dashRedirectUri(), response_type:'code', scope:'identify', state,
  }).toString());
});
app.get('/auth/discord/callback', async(req,res)=>{
  const saved = verifyPayload(parseCookies(req).oauth_state);
  const code = typeof req.query.code==='string' ? req.query.code : '';
  const state = typeof req.query.state==='string' ? req.query.state : '';
  if(!saved || !code || !state || saved.state!==state) return res.status(400).send('ログインに失敗したよ（もう一度やり直してね）');
  setCookie(res,'oauth_state','',0);
  try{
    const tok = await axios.post('https://discord.com/api/oauth2/token', new URLSearchParams({
      client_id:dashClientId(), client_secret:dashClientSecret(), grant_type:'authorization_code', code, redirect_uri:dashRedirectUri(),
    }).toString(), {headers:{'Content-Type':'application/x-www-form-urlencoded'},timeout:10000});
    const me = await axios.get('https://discord.com/api/users/@me',{headers:{Authorization:`Bearer ${tok.data.access_token}`},timeout:10000});
    const u = me.data;
    // アクセストークンは保存しない（誰か、だけを記録する）
    setCookie(res,'session',signPayload({uid:u.id,name:u.global_name||u.username,avatar:u.avatar||null,exp:Date.now()+SESSION_DAYS*86400000}),SESSION_DAYS*86400);
    console.log(`[Dashboard] ログイン: ${u.username} (${u.id})`);
    res.redirect(saved.next||'/dashboard');
  }catch(e){
    const errCode = e.response?.data?.error;
    console.error('[Dashboard] ログインエラー:', e.response?.data||e.message);
    if(errCode==='invalid_client'){
      const dg = diagnoseClientAuth();
      console.error(`[Dashboard] 診断: client_id=${dg.clientId} / Client Secretの長さ=${dg.secretLength}文字`);
      dg.hints.forEach(x=>console.error('[Dashboard] 診断: '+x));
      return res.status(500).send('ログインに失敗したよ…（Client ID と Client Secret の組み合わせが違うみたい。環境変数 DISCORD_CLIENT_SECRET に、Developer Portal の OAuth2 にある Client Secret を入れ直してね。bot のトークンとは別の値だよ）');
    }
    if(errCode==='invalid_grant') return res.status(500).send('ログインに失敗したよ…（リダイレクトURLが Developer Portal の登録と一致していないか、認可コードの有効期限切れかも。もう一度試してね）');
    res.status(500).send('ログインに失敗したよ…（リダイレクトURLとClient Secretの設定を確認してね）');
  }
});
app.get('/logout',(req,res)=>{ setCookie(res,'session','',0); res.redirect('/'); });

// ---- msg-post とそのAPIはbotの持ち主だけ（ログインが設定されている場合のみ。未設定の間は従来どおり）----
app.use(['/msg-post','/api/discord','/api/cw'], async(req,res,next)=>{
  if(!oauthConfigured()) return next();
  const s = getSession(req);
  if(!s){
    if(req.baseUrl==='/msg-post' && req.method==='GET') return res.redirect('/login?next='+encodeURIComponent('/msg-post'));
    return res.status(401).json({status:'error',message:'ログインが必要です'});
  }
  if(!(await isOwnerUser(s.uid))) return res.status(403).json({status:'error',message:'このページはbotの管理者だけが使えます'});
  if(!sameOriginRequest(req)) return res.status(403).json({status:'error',message:'不正なリクエストです'});
  req.user = s; next();
});

// ---- ダッシュボード ----
app.get('/dashboard', needLoginPage, (req,res)=>{
  const fs = require('fs'), path = require('path');
  fs.readFile(path.join(__dirname,'dashboard.html'),'utf-8',(err,data)=>{
    if(err){ res.status(500).send('dashboard.html が見つからないよ。server.js と同じ場所にアップロードしてね'); return; }
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(data);
  });
});
app.use('/api/dash', needLoginApi);

async function guildGuard(req,res,next){
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord botが起動していません'});
  const gid = req.params.gid;
  const guild = /^\d{17,20}$/.test(gid) ? discordClient.guilds.cache.get(gid) : null;
  if(!guild) return res.status(404).json({status:'error',message:'サーバーが見つかりません'});
  if(!(await canManageGuild(req.user.uid,guild))) return res.status(403).json({status:'error',message:'このサーバーの管理者ではありません'});
  req.guild = guild; next();
}
function dashLog(req,msg){ console.log(`[Dashboard] ${req.user.name} (${req.user.uid}) ${req.guild?.name||''}: ${msg}`); }
const isTextChannel = c => !!c && (c.type===0||c.type===5);
const DASH_CHANNEL_TYPES = [
  {type:'eew',label:'地震情報'},{type:'nhk',label:'NHK速報・気象庁情報'},{type:'join_notice',label:'入室通知'},
  {type:'leveling',label:'レベルアップ通知'},{type:'chatwork',label:'Chatwork連携'},{type:'bbs',label:'掲示板連携'},
  {type:'admin',label:'管理者用'},{type:'log',label:'ログ'},{type:'report',label:'報告されたメッセージの送信先'},
];
function memberName(guild,id){ const m = guild.members.cache.get(id); return m ? m.displayName : id; }

app.get('/api/dash/me', async(req,res)=>{
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord botが起動していません'});
  const guilds = await userAdminGuilds(req.user.uid);
  res.json({
    user:{id:req.user.uid,name:req.user.name,avatar:req.user.avatar?`https://cdn.discordapp.com/avatars/${req.user.uid}/${req.user.avatar}.png?size=64`:null},
    isOwner: await isOwnerUser(req.user.uid),
    guilds: guilds.map(g=>({id:g.id,name:g.name,icon:g.iconURL?g.iconURL({size:64}):null,memberCount:g.memberCount})),
  });
});

app.get('/api/dash/guild/:gid/overview', guildGuard, async(req,res)=>{
  try{
    const g = req.guild;
    await g.members.fetch().catch(()=>{}); await g.channels.fetch().catch(()=>{});
    const bots = g.members.cache.filter(m=>m.user.bot).size;
    const ch = g.channels.cache;
    const msgs = await dbQuery('SELECT count FROM discord_message_counts WHERE guild_id=$1',[g.id]);
    const top = await dbQuery('SELECT user_id,xp,level FROM discord_levels WHERE guild_id=$1 ORDER BY xp DESC LIMIT 10',[g.id]);
    res.json({
      name:g.name, icon:g.iconURL?g.iconURL({size:64}):null, memberCount:g.memberCount, humans:g.members.cache.size-bots, bots,
      textChannels:ch.filter(isTextChannel).size, voiceChannels:ch.filter(c=>c.type===2||c.type===13).size,
      roles:g.roles.cache.size, totalMessages:msgs.rows.length?Number(msgs.rows[0].count):0,
      levels:top.rows.map(r=>({userId:r.user_id,name:memberName(g,r.user_id),level:r.level,xp:Number(r.xp)})),
    });
  }catch(e){ console.error('[Dashboard] overview:',e.message); res.status(500).json({status:'error',message:'取得に失敗しました'}); }
});

// ---- NGワード ----
app.get('/api/dash/guild/:gid/ng', guildGuard, async(req,res)=>{
  try{
    const g = req.guild;
    const words = await dbQuery('SELECT id,pattern,is_regex FROM discord_ng_words WHERE guild_id=$1 ORDER BY id',[g.id]);
    const excl = await dbQuery('SELECT channel_id FROM discord_ng_exclude_channels WHERE guild_id=$1',[g.id]);
    const exempt = await dbQuery('SELECT user_id FROM discord_punish_exempt WHERE guild_id=$1',[g.id]);
    const warns = await dbQuery('SELECT user_id,count FROM discord_warnings WHERE guild_id=$1 AND count>0 ORDER BY count DESC LIMIT 50',[g.id]);
    await g.members.fetch().catch(()=>{});
    res.json({
      words:words.rows.map(r=>({id:r.id,pattern:r.pattern,isRegex:!!r.is_regex})),
      excludeChannels:excl.rows.map(r=>({id:r.channel_id,name:g.channels.cache.get(r.channel_id)?.name||r.channel_id})),
      exemptUsers:exempt.rows.map(r=>({id:r.user_id,name:memberName(g,r.user_id)})),
      warnings:warns.rows.map(r=>({userId:r.user_id,name:memberName(g,r.user_id),count:r.count})),
      textChannels:[...g.channels.cache.values()].filter(isTextChannel).sort((a,b)=>a.position-b.position).map(c=>({id:c.id,name:c.name})),
    });
  }catch(e){ console.error('[Dashboard] ng:',e.message); res.status(500).json({status:'error',message:'取得に失敗しました'}); }
});
app.post('/api/dash/guild/:gid/ng/words', guildGuard, async(req,res)=>{
  const raw = String(req.body?.patterns||'').trim();
  const isRegex = req.body?.isRegex===true;
  if(!raw) return res.status(400).json({status:'error',message:'NGワードを入力してね'});
  if(raw.length>500) return res.status(400).json({status:'error',message:'長すぎます（500文字まで）'});
  const patterns = isRegex ? [raw] : raw.split(/[\s,，、]+/).map(p=>p.trim()).filter(Boolean);
  if(isRegex){ try{ new RegExp(raw); }catch{ return res.status(400).json({status:'error',message:'正規表現の書式が正しくないよ'}); } }
  if(patterns.some(p=>p.length>200)) return res.status(400).json({status:'error',message:'1つあたり200文字までです'});
  const added=[], skipped=[];
  for(const p of patterns){
    const r = await dbQuery('INSERT INTO discord_ng_words (guild_id,pattern,is_regex) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING pattern',[req.guild.id,p,isRegex]);
    (r.rowCount>0?added:skipped).push(p);
  }
  dashLog(req,`NGワード追加 ${added.join(',')}`);
  res.json({status:'success',added,skipped});
});
app.delete('/api/dash/guild/:gid/ng/words/:id', guildGuard, async(req,res)=>{
  const id = parseInt(req.params.id,10);
  if(!Number.isInteger(id)) return res.status(400).json({status:'error',message:'IDが正しくありません'});
  const r = await dbQuery('DELETE FROM discord_ng_words WHERE id=$1 AND guild_id=$2 RETURNING pattern',[id,req.guild.id]);
  if(!r.rowCount) return res.status(404).json({status:'error',message:'NGワードが見つかりません'});
  dashLog(req,`NGワード削除 ${r.rows[0].pattern}`);
  res.json({status:'success'});
});
app.post('/api/dash/guild/:gid/ng/exclude', guildGuard, async(req,res)=>{
  const chId = String(req.body?.channelId||'');
  if(!isTextChannel(req.guild.channels.cache.get(chId))) return res.status(400).json({status:'error',message:'このサーバーのテキストチャンネルを選んでね'});
  const ex = await dbQuery('SELECT 1 FROM discord_ng_exclude_channels WHERE guild_id=$1 AND channel_id=$2',[req.guild.id,chId]);
  if(ex.rowCount>0) await dbQuery('DELETE FROM discord_ng_exclude_channels WHERE guild_id=$1 AND channel_id=$2',[req.guild.id,chId]);
  else await dbQuery('INSERT INTO discord_ng_exclude_channels (guild_id,channel_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[req.guild.id,chId]);
  dashLog(req,`NG除外チャンネル ${ex.rowCount>0?'解除':'設定'} ${chId}`);
  res.json({status:'success',excluded:ex.rowCount===0});
});
app.post('/api/dash/guild/:gid/ng/exempt', guildGuard, async(req,res)=>{
  const uid = String(req.body?.userId||'').trim();
  if(!/^\d{17,20}$/.test(uid)) return res.status(400).json({status:'error',message:'ユーザーIDが正しくありません'});
  const ex = await dbQuery('SELECT 1 FROM discord_punish_exempt WHERE guild_id=$1 AND user_id=$2',[req.guild.id,uid]);
  if(ex.rowCount>0) await dbQuery('DELETE FROM discord_punish_exempt WHERE guild_id=$1 AND user_id=$2',[req.guild.id,uid]);
  else await dbQuery('INSERT INTO discord_punish_exempt (guild_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[req.guild.id,uid]);
  dashLog(req,`処罰除外 ${ex.rowCount>0?'解除':'設定'} ${uid}`);
  res.json({status:'success',exempt:ex.rowCount===0});
});
app.post('/api/dash/guild/:gid/ng/warnings/reset', guildGuard, async(req,res)=>{
  const uid = String(req.body?.userId||'').trim();
  if(!/^\d{17,20}$/.test(uid)) return res.status(400).json({status:'error',message:'ユーザーIDが正しくありません'});
  await dbQuery('UPDATE discord_warnings SET count=0,updated_at=NOW() WHERE guild_id=$1 AND user_id=$2',[req.guild.id,uid]);
  dashLog(req,`警告リセット ${uid}`);
  res.json({status:'success'});
});

// ---- 機能のオン/オフ ----
app.get('/api/dash/guild/:gid/features', guildGuard, async(req,res)=>{
  const out = [];
  for(const f of GUILD_FEATURES) out.push({key:f.key,label:f.label,description:f.description,enabled:await isFeatureEnabled(req.guild.id,f.key)});
  res.json({features:out});
});
app.put('/api/dash/guild/:gid/features', guildGuard, async(req,res)=>{
  const key = String(req.body?.feature||'');
  if(!GUILD_FEATURES.some(f=>f.key===key)) return res.status(400).json({status:'error',message:'機能の種類が正しくありません'});
  if(typeof req.body?.enabled!=='boolean') return res.status(400).json({status:'error',message:'有効/無効の指定が正しくありません'});
  await setFeatureEnabled(req.guild.id,key,req.body.enabled);
  dashLog(req,`機能 ${key} を${req.body.enabled?'有効':'無効'}にした`);
  res.json({status:'success',enabled:req.body.enabled});
});

// ---- チャンネル設定 ----
app.get('/api/dash/guild/:gid/channels', guildGuard, async(req,res)=>{
  try{
    const g = req.guild;
    const rows = await dbQuery('SELECT channel_type,channel_id FROM guild_channels WHERE guild_id=$1',[g.id]);
    const cur = Object.fromEntries(rows.rows.map(r=>[r.channel_type,r.channel_id]));
    res.json({
      settings:DASH_CHANNEL_TYPES.map(t=>({type:t.type,label:t.label,channelId:cur[t.type]||null})),
      textChannels:[...g.channels.cache.values()].filter(isTextChannel).sort((a,b)=>a.position-b.position).map(c=>({id:c.id,name:c.name})),
    });
  }catch(e){ console.error('[Dashboard] channels:',e.message); res.status(500).json({status:'error',message:'取得に失敗しました'}); }
});
app.put('/api/dash/guild/:gid/channels', guildGuard, async(req,res)=>{
  const type = String(req.body?.type||'');
  if(!DASH_CHANNEL_TYPES.some(t=>t.type===type)) return res.status(400).json({status:'error',message:'設定の種類が正しくありません'});
  const chId = req.body?.channelId;
  if(chId===null||chId===''){
    await dbQuery('DELETE FROM guild_channels WHERE guild_id=$1 AND channel_type=$2',[req.guild.id,type]);
    dashLog(req,`チャンネル設定 解除 ${type}`);
    return res.json({status:'success'});
  }
  if(!isTextChannel(req.guild.channels.cache.get(String(chId)))) return res.status(400).json({status:'error',message:'このサーバーのテキストチャンネルを選んでね'});
  await setGuildChannel(req.guild.id,type,String(chId));
  dashLog(req,`チャンネル設定 ${type} -> ${chId}`);
  res.json({status:'success'});
});


app.post('/webhook', async (req,res) => {
  try {
    const ev=req.body.webhook_event||req.body;
    if(ev?.room_id){
      ev.webhook_event_type=req.body.webhook_event_type||'message_created';
      ev.webhook_event_time=req.body.webhook_event_time;
      await processWebHook(ev);
      res.status(200).json({status:'success'});
    } else res.status(400).json({error:'Invalid webhook data'});
  } catch { res.status(500).json({error:'Internal server error'}); }
});


app.post('/bbs-webhook',async(req,res)=>{try{const{event_time,name,no,content,channel}=req.body;if(!name||!content){res.status(400).json({error:'Invalid BBS webhook data'});return;}if(discordClient){const jst=event_time?new Date(event_time).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'}):new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});const embed={title:name,description:content,color:0x5cb85c,fields:[no!=null?{name:'No',value:String(no),inline:true}:null,channel?{name:'チャンネル',value:channel,inline:true}:null].filter(Boolean),footer:{text:`BBS | ${jst}`}};const rows=(await dbQuery("SELECT channel_id FROM guild_channels WHERE channel_type='bbs'")).rows;for(const row of rows){const ch=await discordClient.channels.fetch(row.channel_id).catch(()=>null);if(ch)await ch.send({embeds:[embed]}).catch(e=>console.error('[BBS]送信エラー:',e.message));}}res.status(200).json({status:'success'});}catch(e){console.error('[BBS]エラー:',e.message);res.status(500).json({error:'Internal server error'});}});

app.get('/',(req,res)=>res.json({status:'OK',message:'ぼくは元気に稼働中！',timestamp:new Date().toISOString(),dbAvailable}));

app.get('/status',async(req,res)=>{
  const t=await loadJiraiToggles();
  res.json({status:'元気！',timestamp:new Date().toISOString(),uptime:process.uptime(),dbAvailable,jiraiToggles:t});
});

// GET /msg-post → 送信UI（Chatwork/Discord選択可）
app.get('/msg-post', (req,res) => {
  const fs = require('fs');
  const path = require('path');
  const htmlPath = path.join(__dirname, 'msg-post.html');
  fs.readFile(htmlPath, 'utf-8', (err, data) => {
    if(err){ res.status(500).send('msg-post.html が見つからないよ。server.js と同じ場所にアップロードしてね'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(data);
  });
});

// ============================================================
// YouTube WebSub コールバック
// ============================================================
function xmlUnescape(s){ return String(s||'').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&amp;/g,'&'); }

// GET: 購読確認（hub.challenge をそのまま返す）
app.get('/websub/youtube', async(req,res)=>{
  const mode = req.query['hub.mode'], challenge = req.query['hub.challenge'];
  const leaseSeconds = req.query['hub.lease_seconds'], topic = req.query['hub.topic'] || '';
  if((mode==='subscribe'||mode==='unsubscribe') && challenge){
    const channelId = (topic.match(/channel_id=([^&]+)/)||[])[1];
    try{
      if(mode==='subscribe' && channelId){
        // 登録されていないチャンネルの確認リクエストには応じない
        const known = await dbQuery('SELECT 1 FROM youtube_subscriptions WHERE channel_id=$1',[channelId]);
        if(!known.rowCount){ console.warn(`[YouTube] 未登録チャンネルの確認リクエストを拒否: ${channelId}`); return res.status(404).send(''); }
        const lease = parseInt(leaseSeconds||432000);
        await dbQuery('UPDATE youtube_subscriptions SET expires_at=$1, lease_seconds=$2 WHERE channel_id=$3',
          [new Date(Date.now()+lease*1000).toISOString(), lease, channelId]);
      }
    }catch(e){ console.error('[YouTube] 購読確認の処理エラー:', e.message); }
    console.log(`[YouTube] WebSub確認: mode=${mode} channel=${channelId} lease=${leaseSeconds}`);
    return res.status(200).send(challenge);
  }
  res.status(404).send('');
});

// POST: 新着動画の通知（Atomフィード）
app.post('/websub/youtube', express.text({type:['application/atom+xml','application/xml','text/xml']}), async(req,res)=>{
  res.status(200).send('');
  const xml = typeof req.body==='string' ? req.body : '';
  const channelIdQuery = req.query.channel_id || '';
  try{
    const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while((m = entryRe.exec(xml)) !== null){
      const block = m[1];
      const videoId = (block.match(/<yt:videoId>([^<]*)<\/yt:videoId>/))?.[1] || (block.match(/<id>[^<]*:([^:<]+)<\/id>/))?.[1] || '';
      if(!videoId) continue;
      const channelId = channelIdQuery || (block.match(/<yt:channelId>([^<]*)<\/yt:channelId>/))?.[1] || '';
      const title = xmlUnescape((block.match(/<title>([^<]*)<\/title>/))?.[1] || '');
      const channelName = xmlUnescape((block.match(/<name>([^<]*)<\/name>/))?.[1] || '');
      console.log(`[YouTube] 新着動画: ${videoId} "${title}"`);
      await notifyYoutubeVideo({videoId, title, channelName, url:`https://www.youtube.com/watch?v=${videoId}`, channelId});
    }
  }catch(e){ console.error('[YouTube] 通知処理エラー:', e.message); }
});

// ============================================================
// msg-post 用 Discord API
// ============================================================
// サーバー一覧
app.get('/api/discord/guilds', (req,res)=>{
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord bot未起動'});
  res.json([...discordClient.guilds.cache.values()].map(g=>({id:g.id,name:g.name})));
});

// チャンネル一覧（テキスト・アナウンス）
app.get('/api/discord/channels', async(req,res)=>{
  const {guild} = req.query;
  if(!guild) return res.status(400).json({status:'error',message:'guildが必要です'});
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord bot未起動'});
  try{
    const g = await discordClient.guilds.fetch(guild).catch(()=>null);
    if(!g) return res.status(404).json({status:'error',message:'サーバーが見つかりません'});
    await g.channels.fetch();
    res.json([...g.channels.cache.values()].filter(c=>c.type===0||c.type===5).sort((a,b)=>a.position-b.position).map(c=>({id:c.id,name:c.name})));
  }catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// 絵文字一覧
app.get('/api/discord/emojis', async(req,res)=>{
  const {guild} = req.query;
  if(!guild) return res.status(400).json({status:'error',message:'guildが必要です'});
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord bot未起動'});
  try{
    const g = discordClient.guilds.cache.get(guild);
    if(!g) return res.json([]);
    res.json([...g.emojis.cache.values()].map(e=>({id:e.id,name:e.name,url:e.imageURL(),code:`<${e.animated?'a':''}:${e.name}:${e.id}>`})));
  }catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// チャンネルへ送信（スラッシュコマンド文字列などもそのまま送る）
app.post('/api/discord/send', async(req,res)=>{
  const {channelId, content} = req.body||{};
  if(!channelId||!content) return res.status(400).json({status:'error',message:'channelIdとcontentは必須です'});
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord botが起動していません'});
  try{
    const ch = await discordClient.channels.fetch(channelId).catch(()=>null);
    if(!ch) return res.status(404).json({status:'error',message:'チャンネルが見つかりません'});
    await ch.send(content);
    res.json({status:'success'});
  }catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// DM送信
app.post('/api/discord/dm', async(req,res)=>{
  const {userId, content} = req.body||{};
  if(!userId||!content) return res.status(400).json({status:'error',message:'userIdとcontentは必須です'});
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord botが起動していません'});
  try{
    const user = await discordClient.users.fetch(userId).catch(()=>null);
    if(!user) return res.status(404).json({status:'error',message:'ユーザーが見つかりません'});
    await user.send(content);
    res.json({status:'success'});
  }catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// ファイル付き送信（multipart/form-data。channelId か userId のどちらか）
const multer = require('multer');
const multerUpload = multer({storage:multer.memoryStorage(), limits:{fileSize:25*1024*1024}});
app.post('/api/discord/send-with-files', multerUpload.array('files',10), async(req,res)=>{
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord botが起動していません'});
  const {channelId, userId, content} = req.body||{};
  const files = req.files||[];
  if(!content && !files.length) return res.status(400).json({status:'error',message:'contentかファイルが必要です'});
  try{
    const { AttachmentBuilder:AB } = require('discord.js');
    const payload = {};
    if(content) payload.content = content;
    // multerはファイル名をlatin1として読むため、日本語名が文字化けしないようUTF-8に戻す
    const fixName = n => { const u = Buffer.from(n,'latin1').toString('utf8'); return u.includes('\ufffd') ? n : u; };
    if(files.length) payload.files = files.map(f=>new AB(f.buffer,{name:fixName(f.originalname)}));
    if(userId){
      const user = await discordClient.users.fetch(userId).catch(()=>null);
      if(!user) return res.status(404).json({status:'error',message:'ユーザーが見つかりません'});
      await user.send(payload);
    }else if(channelId){
      const ch = await discordClient.channels.fetch(channelId).catch(()=>null);
      if(!ch) return res.status(404).json({status:'error',message:'チャンネルが見つかりません'});
      await ch.send(payload);
    }else{
      return res.status(400).json({status:'error',message:'channelIdまたはuserIdが必要です'});
    }
    res.json({status:'success'});
  }catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// CWルーム一覧API
app.get('/api/cw/rooms', async(req,res)=>{
  try{
    const r=await axios.get('https://api.chatwork.com/v2/rooms',{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
    res.json(r.data.map(rm=>({id:rm.room_id,name:rm.name,type:rm.type,unread:rm.unread_num})));
  }catch(e){res.status(500).json({status:'error',message:e.message});}
});

// CWメッセージ取得API（最新30件）
app.get('/api/cw/messages', async(req,res)=>{
  const {room} = req.query;
  if(!room) return res.status(400).json({status:'error',message:'roomが必要です'});
  try{
    const r=await axios.get(`https://api.chatwork.com/v2/rooms/${room}/messages?force=1`,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
    const msgs=(r.data||[]).slice(-30).map(m=>({
      id:m.message_id,
      name:m.account.name,
      body:m.body,
      time:m.send_time,
    }));
    res.json(msgs);
  }catch(e){res.status(500).json({status:'error',message:e.message});}
});

// Discordメッセージ取得API（最新30件）
app.get('/api/discord/messages', async(req,res)=>{
  const {channel} = req.query;
  if(!channel) return res.status(400).json({status:'error',message:'channelが必要です'});
  if(!discordClient) return res.status(503).json({status:'error',message:'Discord bot未起動'});
  try{
    const ch=await discordClient.channels.fetch(channel).catch(()=>null);
    if(!ch) return res.status(404).json({status:'error',message:'チャンネルが見つかりません'});
    const msgs=await ch.messages.fetch({limit:30});
    res.json([...msgs.values()].map(m=>({
      id:m.id,
      name:m.author.tag,
      avatar:m.author.displayAvatarURL(),
      body:[m.content, m.embeds.length?'[Embed]':'', m.attachments.size?'[添付ファイル]':''].filter(Boolean).join(' '),
      time:Math.floor(m.createdTimestamp/1000),
    })));
  }catch(e){res.status(500).json({status:'error',message:e.message});}
});

app.post('/msg-post', async (req,res) => {
  try {
    const {roomid,msg}=req.body;
    if(!roomid||!msg) return res.status(400).json({status:'error',message:'ルームIDとメッセージ内容は必須です'});
    if(!await CW.isMember(roomid)) return res.status(400).json({status:'error',message:'ルームに参加していません'});
    const converted=msg.replace(/\[返信\s+aid=(\d+)\s+to=([^\]]+)\]/g,'[rp aid=$1 to=$2]').replace(/\[引用\s+aid=(\d+)\s+time=(\d+)\]([\s\S]*?)\[\/引用\]/g,'[qt][qtmeta aid=$1 time=$2]$3[/qt]');
    const id=await CW.send(roomid,converted);
    if(id) res.json({status:'success',messageId:id,convertedMsg:converted});
    else res.status(500).json({status:'error',message:'メッセージ送信に失敗しました'});
  } catch(e){ res.status(500).json({status:'error',message:e.message}); }
});

// ============================================================
// 定期実行タスク
// ============================================================
async function sendDailyGreeting() {
  const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
  const tf=jst.toLocaleDateString('ja-JP',{year:'numeric',month:'long',day:'numeric'});
  const td=jst.toISOString().split('T')[0];
  const ev=await getTodaysEvents();
  let cwMsg=`[info][title]日付変更だよ[/title]あけましておめでとう！\n今日は${tf}だよっ！`;
  if(ev.length) ev.forEach(e=>{cwMsg+=`\n今日は${e}だよっ！`;}); cwMsg+='[/info]';
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){
    if(mem.lastSentDates.get(r)===td) continue;
    const ok=await CW.send(r,cwMsg);
    if(ok){ mem.lastSentDates.set(r,td); mem.messageCounts.set(r,{}); mem.roomResetDates.set(r,td); }
  }
  if(discordClient){
    try{
      const ch=await discordClient.channels.fetch(DISCORD_DATE_CHANGE_CHANNEL_ID);
      if(ch){ let dm=`あけましておめでとう！今日は${tf}だよっ！`; if(ev.length) ev.forEach(e=>{dm+=`\n今日は${e}だよっ！`;}); await ch.send(dm); }
    } catch(e){ console.error('[Discord] 日付変更通知エラー:',e.message); }
  }
}
async function sendNightMsg(){ for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,'11時だよ！ぼくはもう眠くなってきちゃった…').catch(()=>{}); }
async function ohayosekai(){ for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,'おはようせかい').catch(()=>{}); }
async function sendMorningMsg(){
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,'みんなおはよう！\nぼくはまだ眠いなぁ').catch(()=>{});
  for(const area of WEATHER_AREAS){
    const w=await CW.weather(area.code); if(!w?.forecasts?.length) continue;
    const t=w.forecasts[0]; const mx=t.temperature.max?`${t.temperature.max.celsius}℃`:'不明'; const mn=t.temperature.min?.celsius?`${t.temperature.min.celsius}℃`:null;
    let msg=`[info][title]たぶん${area.name}の今日の天気予報[/title]天気は${t.telop||'不明'}だよ\n最高気温は${mx}だよ`; if(mn) msg+=`\n最低気温はたぶん${mn}だよ`; msg+='\n天気概況文はいらない！\nぼくの判断。[/info]';
    for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){ await CW.send(r,msg).catch(()=>{}); await new Promise(r=>setTimeout(r,500)); }
  }
}
async function sendTomorrowWeather(){
  for(const area of WEATHER_AREAS){
    const w=await CW.weather(area.code); if(!w?.forecasts||w.forecasts.length<2) continue;
    const t=w.forecasts[1]; const mx=t.temperature.max?`${t.temperature.max.celsius}℃`:'不明'; const mn=t.temperature.min?.celsius?`${t.temperature.min.celsius}℃`:null;
    let msg=`[info][title]たぶん${area.name}の明日の天気予報[/title]天気は${t.telop||'不明'}だよ\n最高気温は${mx}だよ`; if(mn) msg+=`\n最低気温はたぶん${mn}だよ`; msg+='\n天気概況文はいらない！\nぼくの判断。[/info]';
    for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){ await CW.send(r,msg).catch(()=>{}); await new Promise(r=>setTimeout(r,500)); }
  }
}
async function sendDailyRanking(label){
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){
    const d=await getTodayCounts(r); const ms=await CW.members(r);
    await CW.send(r,(label?label+'\n':'')+await buildRankingMsg('コメ数ランキング！',d,ms,r)).catch(()=>{});
  }
}
async function checkEQ(){
  try{
    const r=await axios.get('https://api.p2pquake.net/v2/history?codes=551&limit=1'); const d=r.data;
    if(!d?.length||!d[0].earthquake||d[0].earthquake.maxScale<10) return;
    const eq=d[0]; const tr=['福岡','北海道','大阪']; let notify=false;
    if(eq.earthquake.maxScale>=30) notify=true;
    else if(eq.earthquake.points?.some(p=>p.scale>=10&&tr.some(t=>(p.pref||'').includes(t)||(p.addr||'').includes(t)))) notify=true;
    else if(tr.some(t=>(eq.earthquake.hypocenter?.name||'').includes(t))) notify=true;
    if(!notify||eq.id===mem.lastEarthquakeId) return;
    mem.lastEarthquakeId=eq.id;
    const sm={10:'1',20:'2',30:'3',40:'4',45:'5弱',50:'5強',55:'6弱',60:'6強',70:'7'};
    const scale=sm[eq.earthquake.maxScale]||(eq.earthquake.maxScale/10);
    const dn=new Date(eq.earthquake.time);
    const mag=eq.earthquake.hypocenter?.magnitude; const magT=(mag===null||mag===-1||mag===undefined)?'まだわかんない':mag;
    const place=eq.earthquake.hypocenter?.name&&eq.earthquake.hypocenter.name!=='不明'?` ${eq.earthquake.hypocenter.name} で`:'';
    const msg=`[info][title]地震情報だよ[/title]${dn.getFullYear()}年${dn.getMonth()+1}月${dn.getDate()}日 ${String(dn.getHours()).padStart(2,'0')}:${String(dn.getMinutes()).padStart(2,'0')} に${place}震度${scale}の地震が発生したよ。\nマグニチュードは${magT}\n引き続き情報に注意してね！[/info]`;
    for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,msg).catch(()=>{});
  } catch{}
}
async function checkAlarms(){
  const r=await dbQuery('SELECT * FROM alarms WHERE scheduled_time<=$1',[new Date()]);
  for(const a of r.rows){
    if(a.room_id) await CW.send(a.room_id,a.message).catch(()=>{});
    if(a.discord_channel_id&&discordClient){
      try{ const ch=await discordClient.channels.fetch(a.discord_channel_id); if(ch) await ch.send(`⏰ ${a.message}`); } catch{}
    }
    await dbQuery('DELETE FROM alarms WHERE id=$1',[a.id]);
  }
}
// 既送済みJMA情報IDセット（再起動でリセットされるが重複送信は短期間のみ）
const jmaSentIds = new Set();
const jmaStartTime = new Date(); // 起動時刻（これより前のエントリは初回スキップ）

// ============================================================
// YouTube WebSub (PubSubHubbub)
// ============================================================
const WEBSUB_HUB = 'https://pubsubhubbub.appspot.com/subscribe';
const BOT_BASE_URL = process.env.BOT_BASE_URL || '';

// ============================================================
// CHUNITHM 楽曲情報
// ============================================================
const CHUNITHM_SONGS_URL = 'https://static.chunisupport.net/v1/songs.json';
const CHUNITHM_DIFFS = ['BASIC','ADVANCED','EXPERT','MASTER','ULTIMA'];
const CHUNITHM_DIFF_COLORS = {BASIC:0x2ecc71,ADVANCED:0xf39c12,EXPERT:0xe74c3c,MASTER:0x9b59b6,ULTIMA:0x2c2c2c};
let chunithmSongs = [];
let chunithmLoading = null;

function chunithmNormalize(s){
  return String(s||'').toLowerCase().replace(/[\s\u3000]+/g,'').replace(/[\u30A1-\u30F6]/g,c=>String.fromCharCode(c.charCodeAt(0)-0x60));
}

// BOM付きJSONにも対応して取得（失敗時は例外）
async function fetchJsonLoose(url){
  const res = await axios.get(url,{timeout:30000,responseType:'text',transformResponse:[d=>d]});
  const text = typeof res.data==='string' ? res.data : JSON.stringify(res.data);
  return JSON.parse(text.replace(/^\uFEFF/,''));
}

// force=true で再取得。取得に失敗した場合は古いキャッシュを残す
async function loadChunithmSongs(force=false){
  if(!force && chunithmSongs.length) return chunithmSongs;
  if(chunithmLoading) return chunithmLoading;
  chunithmLoading = (async()=>{
    try{
      const data = await fetchJsonLoose(CHUNITHM_SONGS_URL);
      const list = Array.isArray(data) ? data : data?.songs;
      if(!Array.isArray(list)||!list.length) throw new Error('songs配列が見つかりません');
      chunithmSongs = list.map(s=>({...s, _t:chunithmNormalize(s.title), _r:chunithmNormalize(s.reading)}));
      console.log(`[CHUNITHM] 楽曲キャッシュ更新: ${chunithmSongs.length}件`);
    }catch(e){ console.error('[CHUNITHM] 楽曲データ取得エラー:', e.message); }
    chunithmLoading = null;
    return chunithmSongs;
  })();
  return chunithmLoading;
}

// 入力文字列から候補を検索（前方一致を優先、最大25件）
function searchChunithmSongs(query){
  const q = chunithmNormalize(query);
  if(!q) return chunithmSongs.slice(0,25);
  const starts=[], contains=[];
  for(const s of chunithmSongs){
    if(s._t.startsWith(q)||s._r.startsWith(q)) starts.push(s);
    else if(s._t.includes(q)||s._r.includes(q)) contains.push(s);
    if(starts.length>=25) break;
  }
  return starts.concat(contains).slice(0,25);
}

// 選択された値（楽曲ID）または入力された曲名から楽曲を特定
function findChunithmSong(value){
  const byId = chunithmSongs.find(s=>s.id===value);
  if(byId) return byId;
  const q = chunithmNormalize(value);
  return chunithmSongs.find(s=>s._t===q) || chunithmSongs.find(s=>s._t.includes(q)||s._r.includes(q)) || null;
}

// 譜面定数からレベル表記（小数第1位が0〜4ならそのまま、5〜9なら+付き）
function chunithmLevelLabel(c){
  if(typeof c!=='number') return '不明';
  const t = Math.round(c*10);
  const base = Math.floor(t/10);
  return (t%10)>=5 ? `${base}+` : `${base}`;
}

function buildChunithmEmbed(song, diff){
  const chart = song.charts?.[diff];
  if(!chart) return null;
  const constText = typeof chart.const==='number'
    ? chart.const.toFixed(1)+(chart.is_const_unknown?'（未確定）':'')
    : '不明';
  const embed = {
    title: song.title,
    description: `**${diff}**`,
    color: CHUNITHM_DIFF_COLORS[diff]||0x7289da,
    fields: [
      {name:'アーティスト', value:song.artist||'不明', inline:false},
      {name:'ジャンル', value:song.genre||'不明', inline:true},
      {name:'BPM', value:song.bpm!=null?String(song.bpm):'不明', inline:true},
      {name:'レベル', value:chunithmLevelLabel(chart.const), inline:true},
      {name:'譜面定数', value:constText, inline:true},
      {name:'ノーツ数', value:chart.notes!=null?String(chart.notes):'不明', inline:true},
      {name:'譜面作者', value:chart.notes_designer||'-', inline:false},
    ],
  };
  if(song.jacket) embed.thumbnail = {url:`https://image.chunisupport.net/jackets/chunithm/${song.jacket}.webp`};
  return embed;
}

// ============================================================
// オンゲキ 楽曲情報
// ============================================================
const ONGEKI_SONGS_URL = 'https://reiwa.f5.si/ongeki_all.json';
const ONGEKI_JACKET_URL = 'https://reiwa.f5.si/jackets/ongeki/';
const ONGEKI_DIFF_KEYS = {BASIC:'BAS',ADVANCED:'ADV',EXPERT:'EXP',MASTER:'MAS',LUNATIC:'LUN'};
const ONGEKI_DIFF_COLORS = {BASIC:0x2ecc71,ADVANCED:0xf39c12,EXPERT:0xe74c3c,MASTER:0x9b59b6,LUNATIC:0xbdc3c7};
let ongekiSongs = [];
let ongekiLoading = null;

// 同じ曲(meta.id)が複数エントリに分かれているため（LUNATIC専用エントリなど）IDで統合する
function mergeOngekiEntries(list){
  const map = new Map();
  for(const e of list){
    const id = e?.meta?.id;
    if(id==null || !e.meta) continue;
    const cur = map.get(id);
    // 難易度ごとのジャケット(img)を保持（LUNATIC専用エントリは通常譜面と別の画像を持つ）
    const imgs = {};
    for(const k of Object.keys(e.data||{})) imgs[k] = e.meta.img;
    if(!cur){ map.set(id,{id:String(id),meta:e.meta,data:{...(e.data||{})},imgs}); continue; }
    const hasNormal = Object.keys(e.data||{}).some(k=>k!=='LUN');
    const curHasNormal = Object.keys(cur.data).some(k=>k!=='LUN');
    if(hasNormal && !curHasNormal) cur.meta = e.meta;
    Object.assign(cur.data, e.data||{});
    Object.assign(cur.imgs, imgs);
  }
  return [...map.values()].map(s=>({...s,_t:chunithmNormalize(s.meta.title)}));
}

async function loadOngekiSongs(force=false){
  if(!force && ongekiSongs.length) return ongekiSongs;
  if(ongekiLoading) return ongekiLoading;
  ongekiLoading = (async()=>{
    try{
      const data = await fetchJsonLoose(ONGEKI_SONGS_URL);
      if(!Array.isArray(data)||!data.length) throw new Error('楽曲配列が見つかりません');
      ongekiSongs = mergeOngekiEntries(data);
      console.log(`[ONGEKI] 楽曲キャッシュ更新: ${ongekiSongs.length}件`);
    }catch(e){ console.error('[ONGEKI] 楽曲データ取得エラー:', e.message); }
    ongekiLoading = null;
    return ongekiSongs;
  })();
  return ongekiLoading;
}

function searchOngekiSongs(query){
  const q = chunithmNormalize(query);
  if(!q) return ongekiSongs.slice(0,25);
  const starts=[], contains=[];
  for(const s of ongekiSongs){
    if(s._t.startsWith(q)) starts.push(s);
    else if(s._t.includes(q)) contains.push(s);
    if(starts.length>=25) break;
  }
  return starts.concat(contains).slice(0,25);
}

function findOngekiSong(value){
  const byId = ongekiSongs.find(s=>s.id===value);
  if(byId) return byId;
  const q = chunithmNormalize(value);
  return ongekiSongs.find(s=>s._t===q) || ongekiSongs.find(s=>s._t.includes(q)) || null;
}

function buildOngekiEmbed(song, diff){
  const chart = song.data?.[ONGEKI_DIFF_KEYS[diff]];
  if(!chart) return null;
  const fmt = n => typeof n==='number' ? n.toFixed(1) : '不明';
  const unknown = chart.is_const_unknown===1 || chart.is_const_unknown===true || chart.is_const_unknown==='1';
  const img = song.imgs?.[ONGEKI_DIFF_KEYS[diff]] || song.meta.img;
  const embed = {
    title: song.meta.title,
    description: `**${diff}**`,
    color: ONGEKI_DIFF_COLORS[diff]||0x7289da,
    fields: [
      {name:'アーティスト', value:song.meta.artist||'不明', inline:false},
      {name:'ジャンル', value:song.meta.genre||'不明', inline:true},
      {name:'レベル', value:fmt(chart.level), inline:true},
      {name:'譜面定数', value:fmt(chart.const)+(unknown?'（未確定）':''), inline:true},
    ],
  };
  if(img) embed.thumbnail = {url:`${ONGEKI_JACKET_URL}${img}.webp`};
  return embed;
}

async function fetchYoutubeChannelName(channelId) {
  try{
    const res = await axios.get(`https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`, {timeout:8000});
    const m = res.data.match(/<author>\s*<name>([^<]+)<\/name>/);
    return m ? m[1].trim() : channelId;
  }catch{ return channelId; }
}

async function subscribeYoutube(channelId) {
  if(!BOT_BASE_URL){ console.error('[YouTube] BOT_BASE_URLが未設定'); return false; }
  const topic = `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelId}`;
  const callback = `${BOT_BASE_URL}/websub/youtube?channel_id=${channelId}`;
  try{
    const params = new URLSearchParams({
      'hub.mode': 'subscribe',
      'hub.topic': topic,
      'hub.callback': callback,
      'hub.lease_seconds': '432000',
    });
    const res = await axios.post(WEBSUB_HUB, params.toString(), {
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      timeout: 10000,
      // 202 Acceptedも成功扱い（PubSubHubbubの正常レスポンス）
      validateStatus: (s) => s >= 200 && s < 300,
    });
    console.log(`[YouTube] 購読リクエスト成功: ${channelId} status=${res.status}`);
    return true;
  }catch(e){
    console.error(`[YouTube] 購読リクエストエラー: ${channelId}`, e.response?.status, e.message);
    return false;
  }
}

async function checkYoutubeSubscriptions() {
  try{
    // channel_idごとに期限切れ/期限1日以内のものを再購読
    const r = await dbQuery(`SELECT DISTINCT channel_id FROM youtube_subscriptions WHERE expires_at IS NULL OR expires_at < NOW() + INTERVAL '1 day'`);
    for(const row of r.rows){
      console.log(`[YouTube] 再購読: ${row.channel_id}`);
      await subscribeYoutube(row.channel_id);
    }
  }catch(e){ console.error('[YouTube] 購読チェックエラー:', e.message); }
}

async function notifyYoutubeVideo({videoId, title, channelName, url, channelId}) {
  const dup = await dbQuery('SELECT 1 FROM youtube_sent_videos WHERE video_id=$1', [videoId]);
  if(dup.rowCount > 0) return;
  await dbQuery('INSERT INTO youtube_sent_videos (video_id) VALUES ($1) ON CONFLICT DO NOTHING', [videoId]);
  await dbQuery('DELETE FROM youtube_sent_videos WHERE id NOT IN (SELECT id FROM youtube_sent_videos ORDER BY notified_at DESC LIMIT 1000)').catch(()=>{});

  // このYouTubeチャンネルの全送信先を取得
  const subs = await dbQuery('SELECT platform, destination_id FROM youtube_subscriptions WHERE channel_id=$1', [channelId]);
  if(!subs.rowCount) return;

  for(const s of subs.rows){
    if(s.platform === 'cw'){
      // CW送信
      const msg = `【YouTube新着動画】\n${channelName}\n「${title}」\n${url}`;
      await CW.send(s.destination_id, msg).catch(()=>{});
    } else if(s.platform === 'discord' && discordClient){
      // Discord送信
      const ch = await discordClient.channels.fetch(s.destination_id).catch(()=>null);
      if(ch) await ch.send({embeds:[{
        title: `🎬 ${title}`,
        url,
        description: `**${channelName}** が動画を投稿したよ！`,
        color: 0xff0000,
        footer: {text: 'YouTube'},
        timestamp: new Date().toISOString(),
      }]}).catch(()=>{});
    }
  }
}

async function checkJmaFeed({sendCw=true, sendDiscord=true}={}){
  try{
    const res = await axios.get('https://www.data.jma.go.jp/developer/xml/feed/extra.xml',{
      timeout:10000, headers:{'User-Agent':'ChatworkBot/1.0'}
    });
    const xml = res.data;

    // entryを全部抽出
    const newEntries = [];
    const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
    let m;
    while((m = entryRe.exec(xml)) !== null){
      const block = m[1];
      const title   = (block.match(/<title>([^<]*)<\/title>/))?.[1]||'';
      const id      = (block.match(/<id>([^<]*)<\/id>/))?.[1]||'';
      const author  = (block.match(/<name>([^<]*)<\/name>/))?.[1]||'';
      const content = (block.match(/<content[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content>/))?.[1]?.trim()||'';
      const updated = (block.match(/<updated>([^<]*)<\/updated>/))?.[1]||'';

      if(!title.includes('Ｒ０６') && !title.includes('R06')) continue;
      if(!id || jmaSentIds.has(id)) continue;

      if(updated){
        const entryTime = new Date(updated);
        if(entryTime < jmaStartTime){ jmaSentIds.add(id); continue; }
      }

      // 分単位キー
      const minuteKey = updated ? updated.substring(0, 16) : 'unknown';
      newEntries.push({id, author, content, minuteKey});
    }

    if(!newEntries.length) return;

    // IDをセットに追加
    for(const e of newEntries){
      jmaSentIds.add(e.id);
      if(jmaSentIds.size > 1000) jmaSentIds.delete(jmaSentIds.values().next().value);
    }

    // 同分内の全エントリを1つにまとめる
    // キー: minuteKey → {authors(重複なし), contents(重複なし)}
    const groups = new Map();
    for(const e of newEntries){
      if(!groups.has(e.minuteKey)) groups.set(e.minuteKey, {authors:[], contents:[]});
      const g = groups.get(e.minuteKey);
      if(!g.authors.includes(e.author)) g.authors.push(e.author);
      if(!g.contents.includes(e.content)) g.contents.push(e.content);
    }

    const nhkRows = discordClient
      ? (await dbQuery("SELECT guild_id,channel_id FROM guild_channels WHERE channel_type='nhk'")).rows
      : [];

    for(const [, g] of groups){
      const titleStr = g.authors.join('・');
      const rawBody = g.contents.join('\n');
      // 口調変換: ください→ね、ます。→たよ。
      const body = rawBody
        .replace(/ください。/g, 'ね。')
        .replace(/ください$/gm, 'ね')
        .replace(/ます。/g, 'たよ。')
        .replace(/ます$/gm, 'たよ');

      // CWに送信
      if(sendCw){
        const cwMsg = `[info][title]${titleStr}[/title]${body}[/info]`;
        for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){
          await CW.send(r, cwMsg).catch(()=>{});
          await new Promise(r=>setTimeout(r,300));
        }
      }

      // Discordに送信
      if(sendDiscord && discordClient && nhkRows.length){
        const embed = {
          title: titleStr,
          description: body,
          color: 0x0066cc,
          footer: {text:'気象庁 防災気象情報'},
          timestamp: new Date().toISOString(),
        };
        for(const row of nhkRows){
          const ch = await discordClient.channels.fetch(row.channel_id).catch(()=>null);
          if(ch) await ch.send({embeds:[embed]}).catch(()=>{});
        }
      }
    }
  }catch(e){ console.error('[JMA] フィード取得エラー:', e.message); }
}

async function checkNhkNews(){
  try{
    const r=await axios.get('https://api.web.nhk/sokuho/news/sokuho_news.xml',{timeout:8000,headers:{'User-Agent':'ChatworkBot/1.0'}});
    const xml=r.data; const fm=xml.match(/<flashNews[^>]*flag="(\d+)"/); if(!fm||fm[1]!=='1') return;
    const rm=xml.match(/<report[^>]*id="([^"]+)"[^>]*>/); const lm=xml.match(/<line>([\s\S]*?)<\/line>/); if(!rm||!lm) return;
    const rid=rm[1]; const lt=lm[1].replace(/<!\[CDATA\[|\]\]>/g,'').trim();
    if(rid===mem.lastNhkNewsId) return; mem.lastNhkNewsId=rid;
    const lnk=(xml.match(/link="([^"]+)"/))?.[1]||'';
    // CWに送信
    const cwMsg=`[info][title]NHK速報[/title]${lt}${lnk?'\n'+lnk:''}[/info]`;
    for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){ await CW.send(r,cwMsg).catch(()=>{}); await new Promise(r=>setTimeout(r,300)); }
    // Discordに送信（nhkチャンネルが設定されているサーバー）
    if(discordClient){
      try{
        const rows=(await dbQuery("SELECT guild_id,channel_id FROM guild_channels WHERE channel_type='nhk'")).rows;
        const embed={title:'NHK速報',description:`${lt}${lnk?`\n[リンク](${lnk})`:''}`,color:0xe74c3c,footer:{text:'NHK NEWS WEB'},timestamp:new Date().toISOString()};
        for(const row of rows){
          const ch=await discordClient.channels.fetch(row.channel_id).catch(()=>null);
          if(ch) await ch.send({embeds:[embed]}).catch(()=>{});
        }
      }catch{}
    }
  } catch{}
}
const WN={暴風警報:'',大雨警報:'',洪水警報:'',大雪警報:'',暴風雪警報:'',波浪警報:'',高潮警報:'',暴風注意報:'',大雨注意報:'',洪水注意報:'',大雪注意報:'',雷注意報:'',濃霧注意報:'',乾燥注意報:'',強風注意報:'',波浪注意報:'',高潮注意報:'',霜注意報:'',低温注意報:''};
async function checkWarnings(){
  try{
    const d=(await axios.get('https://www.jma.go.jp/bosai/warning/data/warning/map.json',{timeout:8000,headers:{'User-Agent':'ChatworkBot/1.0'}})).data;
    for(const pc of ['270000','400000','010000','230000','470000']){
      const pd=d[pc]; if(!pd) continue;
      const cw=new Set(); if(pd.warning?.items) for(const it of pd.warning.items) if(it.warnings) for(const w of it.warnings) if(w.status==='発表'||w.status==='継続') cw.add(w.type);
      const pw=mem.sentWarnings.get(pc)||new Set();
      const issued=[...cw].filter(w=>!pw.has(w)); const lifted=[...pw].filter(w=>!cw.has(w));
      if(issued.length){ const ic=issued.map(w=>`${WN[w]} ${w}`).join('、'); const msg=`[info][title]気象警報・注意報 発令[/title]${pd.areaName||pc}に\n${ic}\nが発令されました。引き続き情報に注意してね！[/info]`; for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){ await CW.send(r,msg).catch(()=>{}); await new Promise(r=>setTimeout(r,300)); } }
      if(lifted.length){ const ic=lifted.map(w=>`${WN[w]} ${w}`).join('、'); const msg=`[info][title]気象警報・注意報 解除[/title]${pd.areaName||pc}の\n${ic}\nが解除されました。[/info]`; for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){ await CW.send(r,msg).catch(()=>{}); await new Promise(r=>setTimeout(r,300)); } }
      mem.sentWarnings.set(pc,cw);
    }
  } catch{}
}
async function cleanup(){ const d=new Date(); d.setDate(d.getDate()-2); await dbQuery('DELETE FROM message_logs WHERE created_at<$1 AND room_id=$2',[d,LOG_ROOM_ID]).catch(()=>{}); }
async function send311(isMemorial){
  const y=new Date().getFullYear()-2011;
  const msg=isMemorial?`今日は3月11日。東日本大震災から${y}年が経ちました。\n2011年3月11日14時46分、日本は観測史上最大級の地震と大津波に見舞われ、多くの尊い命が失われました。\n今もなお、あの日の記憶や想いを胸に生きている方々がいます。\n\n普段の何気ない日常が、決して当たり前ではないことを改めて考える日でもあります。\n震災で亡くなられた方々、そして被災されたすべての方々に心を寄せたいと思います。\n\nまもなく14時46分です。\n犠牲になられた方々へ、黙祷を捧げましょう。`:'黙祷';
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,msg).catch(()=>{});
}

cron.schedule('0 0 0 * * *',  async()=>{await ohayosekai(); await sendDailyGreeting();},{timezone:'Asia/Tokyo'});
cron.schedule('5 0 0 * * *',  async()=>await cleanup(),                                   {timezone:'Asia/Tokyo'});
cron.schedule('0 0 23 * * *', async()=>await sendNightMsg(),                               {timezone:'Asia/Tokyo'});
cron.schedule('0 55 23 * * *',async()=>await sendDailyRanking('2026年最後の日付変更の前のランキング'), {timezone:'Asia/Tokyo'});
cron.schedule('0 59 23 * * *',async()=>await sendDailyRanking('2026年最後ののコメ数ランキングだよっ！'), {timezone:'Asia/Tokyo'});
cron.schedule('0 0 6 * * *',  async()=>await sendMorningMsg(),                            {timezone:'Asia/Tokyo'});
cron.schedule('0 0 18 * * *', async()=>await sendTomorrowWeather(),                       {timezone:'Asia/Tokyo'});

// 1時間おき: CHUNITHM・オンゲキの楽曲データを再取得（失敗時は古いキャッシュを維持）
cron.schedule('0 * * * *', async()=>{ await Promise.allSettled([loadChunithmSongs(true), loadOngekiSongs(true)]); },{timezone:'Asia/Tokyo'});

// 1分毎: サーバーステータス更新
cron.schedule('* * * * *', async()=>{
  if(!discordClient) return;
  try{
    const rows=(await dbQuery('SELECT guild_id FROM server_status_channels')).rows;
    for(const row of rows){
      const guild=discordClient.guilds.cache.get(row.guild_id)||await discordClient.guilds.fetch(row.guild_id).catch(()=>null);
      if(guild) await updateServerStatus(guild);
    }
  }catch(e){console.error('[ServerStatus] cronエラー:',e.message);}
});

cron.schedule('*/1 * * * *',  async()=>{ await checkEQ(); await checkAlarms(); await checkNhkNews(); await checkWarnings(); await checkJmaFeed({sendCw:false, sendDiscord:true}); await checkYoutubeSubscriptions(); },{timezone:'Asia/Tokyo'});
// 気象庁CW送信は10分おき（0,10,20,30,40,50分）
cron.schedule('0,10,20,30,40,50 * * * *', async()=>{ await checkJmaFeed({sendCw:true, sendDiscord:false}); },{timezone:'Asia/Tokyo'});
cron.schedule('45 14 11 3 *', async()=>await send311(true),  {timezone:'Asia/Tokyo'});
cron.schedule('46 14 11 3 *', async()=>await send311(false), {timezone:'Asia/Tokyo'});

// ============================================================
// Discord
// ============================================================

// Chatworkタグ → Discord用テキスト変換
// [info][title]タイトル[/title]本文[/info] → **タイトル**\n本文
function cwToDiscordText(text) {
  return text
    .replace(/\[info\]\[title\]([\s\S]*?)\[\/title\]([\s\S]*?)\[\/info\]/g, (_,t,body)=>`**${t.trim()}**\n${body.trim()}`)
    .replace(/\[info\]([\s\S]*?)\[\/info\]/g, '$1')
    .replace(/\[title\]([\s\S]*?)\[\/title\]/g, '**$1**')
    .replace(/\[dtext:chatroom_member_is\]/g, 'メンバー「')
    .replace(/\[dtext:chatroom_leaved\]/g, 'が退席しました。')
    .replace(/\[dtext:chatroom_added\]/g, 'を追加しました。')
    .replace(/\[dtext:chatroom_chat_joined\]/g, 'チャットに参加しました。')
    .replace(/\[dtext:chatroom_description_is\]/g, '概要を「')
    .replace(/\[dtext:chatroom_changed\]/g, '」に変更しました。')
    .replace(/\[dtext:task_added\]/g, 'タスクを追加しました。')
    .replace(/\[dtext:task_edited\]/g, 'タスクを編集しました。')
    .replace(/\[dtext:task_deleted\]/g, 'このタスクは削除されました')
    .replace(/\[dtext:chatroom_deleted\]/g, '」を削除しました。')
    .replace(/\[dtext:chatroom_set\]/g, '」に設定しました。')
    .replace(/\[deleted\]/g, 'メッセージは削除されました')
    .replace(/\[piconname:\d+\]/g, '').replace(/\[picon:\d+\]/g, '')
    .replace(/\[To:\d+\]/g, '').replace(/\[rp aid=\d+ to=\d+-\d+\]\s*/g, '（返信）')
    .replace(/\[qt\][\s\S]*?\[\/qt\]/g, '（引用）')
    .replace(/\[hr\]/g, '──────────')
    .replace(/\[[^\]]+\]/g, '')
    .trim();
}

async function sendToDiscord(content) {
  if(!DISCORD_WEBHOOK_URL) return null;
  try{ return (await axios.post(DISCORD_WEBHOOK_URL+'?wait=true',{content},{headers:{'Content-Type':'application/json'}})).data.id||null; } catch{ return null; }
}

// Embedでwebhook送信
// opts: { title, description, color, fields:[{name,value,inline}], footer }
async function sendToDiscordEmbed(opts) {
  if(!discordClient) return [];
  const embed = {
    title: opts.title || null,
    description: opts.description || null,
    color: opts.color ?? 0x7289da,
  };
  if(opts.fields?.length) embed.fields = opts.fields;
  if(opts.footer) embed.footer = { text: opts.footer };
  const ids = [];
  try{
    // /chatwork でチャンネルを設定したサーバーすべてに送る（設定が無ければ何も送らない）
    const rows = (await dbQuery("SELECT channel_id FROM guild_channels WHERE channel_type='chatwork'")).rows;
    for(const row of rows){
      try{
        const ch = await discordClient.channels.fetch(row.channel_id).catch(()=>null);
        if(!ch) continue;
        const m = await ch.send({ embeds: [embed] });
        if(m?.id) ids.push(m.id);
      }catch(e){ console.error('[Discord] Embed送信エラー:', e.message); }
    }
  }catch(e){ console.error('[Discord] Embed送信エラー:', e.message); }
  return ids;
}

// Discordクライアントからチャンネルにembedを送る
async function sendEmbedToChannel(channel, opts) {
  const embed = {
    title: opts.title || null,
    description: opts.description || null,
    color: opts.color ?? 0x7289da,
  };
  if(opts.fields?.length) embed.fields = opts.fields;
  if(opts.footer) embed.footer = { text: opts.footer };
  return channel.send({ embeds: [embed] });
}

let discordClient = null;
const discordWebhookMsgIds = new Set();
// Discord→CWで送ったCWメッセージIDのキャッシュ（ループ防止、1分TTL）
// Map<cwMessageId, expireAt(ms)>
const cwMsgIdsFromDiscord = new Map();
function addCwMsgFromDiscord(cwId) {
  cwMsgIdsFromDiscord.set(String(cwId), Date.now() + 60000);
  // 期限切れエントリを定期削除
  for(const [k, exp] of cwMsgIdsFromDiscord) {
    if(Date.now() > exp) cwMsgIdsFromDiscord.delete(k);
  }
}
function isCwMsgFromDiscord(cwId) {
  const exp = cwMsgIdsFromDiscord.get(String(cwId));
  if(!exp) return false;
  if(Date.now() > exp) { cwMsgIdsFromDiscord.delete(String(cwId)); return false; }
  return true;
}

if(DISCORD_BOT_TOKEN){
  discordClient = new Client({intents:[
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.DirectMessageReactions,
  ], partials: [Partials.Channel, Partials.Message]});

  discordClient.once(Events.ClientReady, async(c)=>{
    console.log(`[Discord] bot起動: ${c.user.tag}`);
    // CHUNITHM楽曲データを起動時にキャッシュ
    loadChunithmSongs().catch(()=>{});
    loadOngekiSongs().catch(()=>{});
    const ADMIN_PERM = PermissionFlagsBits.ManageMessages;

    const cmds = [
      // ━━ 誰でも使えるコマンド ━━
      new SlashCommandBuilder().setName('help').setDescription('コマンド一覧を表示するよ'),
      new SlashCommandBuilder().setName('omikuji-setting').setDescription('このサーバーでおみくじを使えるようにするか設定するよ（初期設定は無効）')
        .addBooleanOption(o=>o.setName('enabled').setDescription('true=有効 / false=無効（省略すると今の設定を表示するよ）'))
        .setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('normal-omikuji').setDescription('普通のおみくじを引くよっ！（大凶が極端に多くないよ）'),
      new SlashCommandBuilder().setName('normal-omikuji-n').setDescription('普通のおみくじをN回引くよ（大凶が極端に多くないよ）').addIntegerOption(o=>o.setName('count').setDescription('回数（1〜10000）').setRequired(true).setMinValue(1).setMaxValue(10000)),
      new SlashCommandBuilder().setName('omikuji-n').setDescription('おみくじをN回引くよ（大凶99%版）').addIntegerOption(o=>o.setName('count').setDescription('回数（1〜10000）').setRequired(true).setMinValue(1).setMaxValue(10000)),
      new SlashCommandBuilder().setName('yes-or-no').setDescription('yes/noをランダム回答するよ'),
      new SlashCommandBuilder().setName('wiki').setDescription('Wikipediaを検索するよ').addStringOption(o=>o.setName('word').setDescription('検索ワード').setRequired(true)),
      new SlashCommandBuilder().setName('today').setDescription('今日の日付とイベントを表示するよ'),
      new SlashCommandBuilder().setName('lyric').setDescription('歌詞を取得するよ').addStringOption(o=>o.setName('url').setDescription('utaten.com/uta-net.com/atwiki.jpのURL').setRequired(true)),
      new SlashCommandBuilder().setName('scratch-user').setDescription('Scratchユーザー情報を表示するよ').addStringOption(o=>o.setName('username').setDescription('ユーザー名').setRequired(true)),
      new SlashCommandBuilder().setName('scratch-project').setDescription('Scratchプロジェクト情報を表示するよ').addStringOption(o=>o.setName('id').setDescription('プロジェクトID').setRequired(true)),
      new SlashCommandBuilder().setName('song-typing-info').setDescription('歌詞タイピング情報を表示するよ').addStringOption(o=>o.setName('id').setDescription('曲ID').setRequired(true)),
      new SlashCommandBuilder().setName('alarm').setDescription('このチャンネルにアラームを設定するよ').addStringOption(o=>o.setName('datetime').setDescription('日時（YYYY-MM-DD HH:MM）').setRequired(true)).addStringOption(o=>o.setName('message').setDescription('メッセージ').setRequired(true)),
      // ━━ 管理者専用コマンド ━━
      new SlashCommandBuilder().setName('clear').setDescription('メッセージを指定数削除するよ').addIntegerOption(o=>o.setName('count').setDescription('削除数（1〜100）').setRequired(true).setMinValue(1).setMaxValue(100)).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('prohibit').setDescription('このチャンネルで発言禁止にするよ').addStringOption(o=>o.setName('duration').setDescription('時間（例: 5m, 1h、最大3h）').setRequired(true)).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('release').setDescription('このチャンネルの発言禁止を解除するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('ban').setDescription('Discordサーバーからbanするよ').addUserOption(o=>o.setName('user').setDescription('対象ユーザー').setRequired(true)).addStringOption(o=>o.setName('reason').setDescription('理由（省略可）')).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('unban').setDescription('Discordサーバーのbanを解除するよ').addStringOption(o=>o.setName('user-id').setDescription('DiscordユーザーID').setRequired(true)).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('blacklist').setDescription('CWブラックリストを確認するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('kick').setDescription('Discordサーバーからキックするよ').addUserOption(o=>o.setName('user').setDescription('対象ユーザー').setRequired(true)).addStringOption(o=>o.setName('reason').setDescription('理由（省略可）')).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('mute').setDescription('DiscordユーザーをタイムアウトするよDefault30分').addUserOption(o=>o.setName('user').setDescription('対象ユーザー').setRequired(true)).addIntegerOption(o=>o.setName('minutes').setDescription('タイムアウト時間（分、デフォルト30）').setMinValue(1).setMaxValue(40320)).setDefaultMemberPermissions(ADMIN_PERM),
      // チャンネル設定コマンド
      new SlashCommandBuilder().setName('eew').setDescription('このチャンネルを地震情報チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('nhk').setDescription('このチャンネルをNHK速報チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('youtube-notice').setDescription('YouTubeチャンネルの新着動画通知を設定するよ')
        .addStringOption(o=>o.setName('channel-id').setDescription('YouTubeチャンネルID（UC...）').setRequired(true))
        .setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('eew-test').setDescription('緊急地震速報のテスト表示をするよ')
        .addNumberOption(o=>o.setName('lat').setDescription('震源の緯度（例: 35.6）').setRequired(true).setMinValue(24).setMaxValue(46))
        .addNumberOption(o=>o.setName('lng').setDescription('震源の経度（例: 137.0）').setRequired(true).setMinValue(122).setMaxValue(150))
        .addNumberOption(o=>o.setName('magnitude').setDescription('マグニチュード（1〜10）').setRequired(true).setMinValue(1).setMaxValue(10))
        .addNumberOption(o=>o.setName('depth').setDescription('震源の深さ（km、デフォルト10）').setMinValue(0).setMaxValue(700)),
      new SlashCommandBuilder().setName('join').setDescription('ボイスチャンネルに参加するよ（指定時間後に自動退出）').addStringOption(o=>o.setName('time').setDescription('参加時間（例: 3h30m, 30m, 1h）').setRequired(true)),
      new SlashCommandBuilder().setName('leave').setDescription('ボイスチャンネルから退出するよ'),
      new SlashCommandBuilder().setName('fabrication').setDescription('.')
        .addUserOption(o=>o.setName('user').setDescription('user').setRequired(true))
        .addStringOption(o=>o.setName('contents').setDescription('contents').setRequired(true))
        .setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('join-notice').setDescription('このチャンネルを入室通知チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('leveling').setDescription('このチャンネルをレベルアップ通知チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('chatwork').setDescription('このチャンネルをChatwork連携チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('bbs').setDescription('このチャンネルを掲示板連携チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('admin').setDescription('このチャンネルを管理者チャンネルに設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('log').setDescription('このチャンネルでログを受け取るように設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      // Discord NGワード（サーバーごと）
      new SlashCommandBuilder().setName('rank').setDescription('自分のレベルとXPを確認するよ'),
      new SlashCommandBuilder().setName('event').setDescription('イベントを登録・一覧・削除するよ')
        .addSubcommand(s=>s.setName('add').setDescription('イベントを登録するよ').addStringOption(o=>o.setName('date').setDescription('日付（MM-DD形式、例: 06-15）').setRequired(true)).addStringOption(o=>o.setName('content').setDescription('イベント内容').setRequired(true)))
        .addSubcommand(s=>s.setName('list').setDescription('指定日のイベント一覧を表示するよ').addStringOption(o=>o.setName('date').setDescription('日付（MM-DD形式、省略で今日）')))
        .addSubcommand(s=>s.setName('delete').setDescription('イベントを削除するよ').addIntegerOption(o=>o.setName('id').setDescription('イベントID').setRequired(true)))
        .setDefaultMemberPermissions(ADMIN_PERM),
      (()=>{const b=new SlashCommandBuilder().setName('role-panel').setDescription('ロールパネルを作成するよ').addStringOption(o=>o.setName('title').setDescription('パネルのタイトル').setRequired(true));for(let i=1;i<=24;i++)b.addRoleOption(o=>o.setName(`role${i}`).setDescription(`ロール${i}`).setRequired(i===1));return b.setDefaultMemberPermissions(ADMIN_PERM);})(),
      new SlashCommandBuilder().setName('verify').setDescription('認証パネルを作成するよ').addRoleOption(o=>o.setName('role').setDescription('認証時に付与するロール').setRequired(true)).addStringOption(o=>o.setName('title').setDescription('タイトル（省略可）')).addStringOption(o=>o.setName('description').setDescription('説明文（省略可）')).setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('server-status').setDescription('サーバー概要カテゴリを作成して1分毎に更新するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('contact').setDescription('管理者に連絡するよ').addStringOption(o=>o.setName('message').setDescription('管理者への内容').setRequired(true)),
      new SlashCommandBuilder().setName('chunithm-info').setDescription('CHUNITHMの譜面情報を表示するよ')
        .addStringOption(o=>o.setName('music').setDescription('楽曲名').setRequired(true).setAutocomplete(true))
        .addStringOption(o=>o.setName('difficulty').setDescription('難易度').setRequired(true).addChoices(...CHUNITHM_DIFFS.map(d=>({name:d,value:d})))),
      new SlashCommandBuilder().setName('ongeki-info').setDescription('オンゲキの譜面情報を表示するよ')
        .addStringOption(o=>o.setName('music').setDescription('楽曲名').setRequired(true).setAutocomplete(true))
        .addStringOption(o=>o.setName('difficulty').setDescription('難易度').setRequired(true).addChoices(...Object.keys(ONGEKI_DIFF_KEYS).map(d=>({name:d,value:d})))),
      new SlashCommandBuilder().setName('report-channel').setDescription('このチャンネルを報告されたメッセージの送信先に設定するよ').setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('ng').setDescription('NGワードを管理するよ')
        .addSubcommand(s=>s.setName('add').setDescription('NGワードを追加するよ').addStringOption(o=>o.setName('pattern').setDescription('NG文字列（スペース・カンマ区切りで複数可）').setRequired(true)).addBooleanOption(o=>o.setName('is-regex').setDescription('正規表現として扱う')))
        .addSubcommand(s=>s.setName('list').setDescription('NGワード一覧を表示するよ'))
        .addSubcommand(s=>s.setName('remove').setDescription('NGワードを削除するよ').addIntegerOption(o=>o.setName('id').setDescription('NGワードのID').setRequired(true)))
        .addSubcommand(s=>s.setName('exclude').setDescription('このチャンネルをNGワードチェックから除外・解除するよ'))
        .addSubcommand(s=>s.setName('exempt').setDescription('ユーザーを処罰（タイムアウト/BAN）の対象から除外・解除するよ').addUserOption(o=>o.setName('user').setDescription('対象ユーザー').setRequired(true)))
        .addSubcommand(s=>s.setName('warning-reset').setDescription('ユーザーの警告回数をリセットするよ').addUserOption(o=>o.setName('user').setDescription('対象ユーザー').setRequired(true)))
        .setDefaultMemberPermissions(ADMIN_PERM),
      new SlashCommandBuilder().setName('contact-role').setDescription('問い合わせ管理者ロールを管理するよ')
        .addSubcommand(s=>s.setName('add').setDescription('管理者ロールを追加するよ').addRoleOption(o=>o.setName('role').setDescription('管理者ロール').setRequired(true)))
        .addSubcommand(s=>s.setName('remove').setDescription('管理者ロールを削除するよ').addRoleOption(o=>o.setName('role').setDescription('削除するロール').setRequired(true)))
        .addSubcommand(s=>s.setName('list').setDescription('管理者ロール一覧を表示するよ'))
        .setDefaultMemberPermissions(ADMIN_PERM),
      new ContextMenuCommandBuilder().setName(REPORT_CTX_NAME).setType(ApplicationCommandType.Message).setDMPermission(false),
    ].map(c=>c.toJSON());

    try{
      const rest=new REST({version:'10'}).setToken(DISCORD_BOT_TOKEN);
      await rest.put(Routes.applicationCommands(c.user.id),{body:cmds});
      console.log('[Discord] スラッシュコマンド登録完了');
    } catch(e){ console.error('[Discord] コマンド登録エラー:',e.message); }
  });

  discordClient.on(Events.InteractionCreate, async(interaction)=>{
    if(!interaction.isChatInputCommand()) return;
    const cmd=interaction.commandName;
    const isAdmin=interaction.memberPermissions?.has(PermissionFlagsBits.ManageMessages)||false;
    const CW_ROOM=CW_ROOM_ID_FOR_DISCORD;

    // コマンド使用をlogチャンネルに記録（fabricationは除外）
    if(interaction.guild && cmd !== 'fabrication'){
      (async()=>{
        try{
          const logChId = await getGuildChannel(interaction.guild.id,'log');
          if(!logChId||logChId===interaction.channelId) return;
          const logCh = interaction.guild.channels.cache.get(logChId);
          if(!logCh) return;
          // オプションを文字列化
          const opts = interaction.options?.data?.map(o=>`${o.name}:${o.value??o.options?.map(s=>`${s.name}:${s.value}`).join(' ')??''}`).join(' ')||'';
          await logCh.send({embeds:[{
            description:`\`/${cmd}${opts?' '+opts:''}\``,
            color:0x444466,
            author:{name:`${interaction.user.tag} (#${interaction.channel?.name||'DM'})`,icon_url:interaction.user.displayAvatarURL()},
            footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}
          }]});
        }catch{}
      })();
    }

    // embed返信ヘルパー
    const reply = (desc, opts={}) => interaction.editReply({
      embeds:[{
        title: opts.title||null,
        description: String(desc).substring(0,4096),
        color: opts.color??0x7289da,
        fields: opts.fields||[],
        footer: opts.footer?{text:opts.footer}:undefined
      }],
      content: ''
    });
    const replyErr = (desc) => reply(desc, {color:0xe74c3c, title:'エラー'});

    // Discord投稿規制チェック用ヘルパー
    const checkProhibit=async()=>{
      if(isAdmin) return false;
      const r=await dbQuery('SELECT ends_at FROM discord_prohibit WHERE channel_id=$1 AND ends_at>NOW()',[interaction.channelId]);
      return r.rowCount>0;
    };

    try{
      await interaction.deferReply({ephemeral: cmd==='fabrication' || cmd==='contact'});

      // ── /help ──
      if(cmd==='help'){
        const lines=[
          '**一般コマンド**',
          '`/normal-omikuji` - 普通のおみくじ（有効にしたサーバーのみ）',
          '`/normal-omikuji-n [count]` - 普通のおみくじN連（有効にしたサーバーのみ）',
          '`/omikuji-n [count]` - おみくじN連（大凶99%版・有効にしたサーバーのみ）',
          '`/yes-or-no` - yes/noをランダム回答',
          '`/wiki [word]` - Wikipedia検索',
          '`/today` - 今日の日付とイベント',
          '`/lyric [url]` - 歌詞取得',
          '`/scratch-user [username]` - Scratchユーザー情報',
          '`/scratch-project [id]` - Scratchプロジェクト情報',
          '`/song-typing-info [id]` - 歌詞タイピング情報',
          '`/alarm [datetime] [message]` - アラーム設定',
          '`/chunithm-info [music] [difficulty]` - CHUNITHMの譜面情報（レベル・譜面定数・ノーツ数など）',
          '`/ongeki-info [music] [difficulty]` - オンゲキの譜面情報（レベル・譜面定数）',
          '`/contact [message]` - 管理者に問い合わせる（専用チャンネルが作られるよ）',
          '「メッセージを長押し → アプリ → 管理者にこっそり報告」 - 問題のあるメッセージを管理者にだけ報告する（報告したことは他の人には見えないよ）',
          '`/event add/list/delete` - イベント管理',
          '`/rank` - レベル・XPの確認（/leveling でチャンネルを設定したサーバーで使えるよ）',
          '',
          '`/join` / `/leave` - VCに参加・退出',
          '',
          '**管理者専用**',
          '`/omikuji-setting [enabled]` - このサーバーでおみくじを使えるようにする・やめる（初期設定は無効）',
          '`/clear [count]` - メッセージを指定数削除',
          '`/prohibit [duration]` - 発言禁止（例: 5m, 1h）',
          '`/release` - 発言禁止解除',
          '`/ban [user] [reason]` - BANする',
          '`/unban [user_id]` - BAN解除',
          '`/blacklist` - BANリスト確認',
          '`/kick [user] [reason]` - キック',
          '`/mute [user] [minutes]` - タイムアウト',
          '`/role-panel` - ロールパネル作成',
          '`/verify` - 認証パネル作成',
          '`/ng add/list/remove/exclude/exempt/warning-reset` - NGワード管理（addはスペース・カンマ区切りで複数可、exemptは処罰除外ユーザーの設定・解除）',
          '`/server-status` - サーバー概要チャンネル作成・更新',
          '`/eew` - 地震情報チャンネル設定',
          '`/eew-test` - EEWテスト地図生成',
          '`/nhk` - NHK速報・気象庁情報チャンネル設定',
          '`/report-channel` - 報告されたメッセージの送信先チャンネル設定（タイムアウト・キック・BANのボタン付き）',
          '`/join-notice` / `/leveling` / `/chatwork` / `/bbs` / `/admin` / `/log` - チャンネル設定',
        ];
        await reply(lines.join('\n'), {title:'コマンド一覧'}); return;
      }

      // ── おみくじのオン/オフ（サーバーごと。初期設定は無効）──
      if(cmd==='omikuji-setting'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        const flag=interaction.options.getBoolean('enabled');
        if(flag===null){
          const cur=await isFeatureEnabled(interaction.guild.id,'omikuji');
          await reply(`このサーバーのおみくじは、今は**${cur?'有効':'無効'}**だよ`,{title:'おみくじの設定'});return;
        }
        await setFeatureEnabled(interaction.guild.id,'omikuji',flag);
        await reply(flag?'このサーバーでおみくじを**有効**にしたよ。「おみくじ」「おみくじ10連」と書き込んだり、/normal-omikuji などのコマンドで引けるよ':'このサーバーでおみくじを**無効**にしたよ',{title:'おみくじの設定',color:flag?0x2ecc71:0x95a5a6});
        return;
      }
      // おみくじ系は、有効にしたサーバーだけで使える（DMはサーバーの設定が無いのでそのまま使える）
      if((cmd==='normal-omikuji'||cmd==='normal-omikuji-n'||cmd==='omikuji-n') && interaction.guild && !(await isFeatureEnabled(interaction.guild.id,'omikuji'))){
        await replyErr('このサーバーではおみくじが有効になっていないよ。管理者が /omikuji-setting で有効にできるよ'); return;
      }
      // ── おみくじ系スラッシュコマンド ──
      if(cmd==='normal-omikuji'){ await reply(`普通のおみくじの結果は…\n**${CW.drawNormalOmikuji()}**\nだよっ！`, {title:'普通のおみくじ'}); return; }
      if(cmd==='normal-omikuji-n'){
        const n=Math.min(interaction.options.getInteger('count'),10000);
        const rs=Array.from({length:n},()=>CW.drawNormalOmikuji());
        await reply(`普通のおみくじ${n}連の結果は…\n**${CW.summarizeOmikuji(rs)}**\nだよっ！`, {title:`普通のおみくじ${n}連`}); return;
      }
      if(cmd==='omikuji-n'){
        const n=Math.min(interaction.options.getInteger('count'),10000);
        const rs=Array.from({length:n},()=>CW.drawOmikuji());
        await reply(`おみくじ${n}連の結果は…\n**${CW.summarizeOmikuji(rs)}**\nだよっ！`, {title:`おみくじ${n}連（大凶99%版）`}); return;
      }
      if(cmd==='yes-or-no'){ await reply(`答えは「**${await CW.yesOrNo()}**」だよっ！`, {title:'yes or no'}); return; }

      // ── wiki ──
      if(cmd==='wiki'){ await reply(await CW.wikipedia(interaction.options.getString('word')), {title:'Wikipedia'}); return; }

      // ── today ──
      if(cmd==='today'){
        const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
        const ev=await getTodaysEvents();
        let msg=`今日は**${jst.toLocaleDateString('ja-JP',{year:'numeric',month:'long',day:'numeric'})}**だよっ！`;
        if(ev.length) ev.forEach(e=>{msg+=`\n今日は${e}だよっ！`;}); await reply(msg, {title:'今日の情報'}); return;
      }

      // ── lyric ──
      if(cmd==='lyric'){
        const url=interaction.options.getString('url');
        if(!(url.includes('utaten.com')||url.includes('uta-net.com')||url.includes('atwiki.jp'))){ await replyErr('対応URLはutaten.com、uta-net.com、atwiki.jpだよ！'); return; }
        const lyr=await CW.lyrics(url);
        // Chatworkタグを除去してDiscord用に変換
        const disc=lyr.replace(/\[info\]\[title\]([^\[]*)\[\/title\]/g,'**$1**\n').replace(/\[\/info\]/g,'').replace(/\[.*?\]/g,'');
        await reply(disc, {title:'歌詞'}); return;
      }

      // ── scratch ──
      if(cmd==='scratch-user'){ const r=await CW.scratchUser(interaction.options.getString('username')); await reply(r.replace(/\[.*?\]/g,'').substring(0,1900)); return; }
      if(cmd==='scratch-project'){ const r=await CW.scratchProject(interaction.options.getString('id')); await reply(r.replace(/\[.*?\]/g,'').substring(0,1900)); return; }

      // ── song_typing_info ──
      if(cmd==='song-typing-info'){ const r=await getSongTypingInfo(interaction.options.getString('id')); await reply(r.replace(/\[.*?\]/g,'').substring(0,1900)); return; }

      // ── romera ──

      // ── message_total ──

      // ── alarm ──
      if(cmd==='alarm'){
        const dt=interaction.options.getString('datetime'); const msg=interaction.options.getString('message');
        const mx=dt.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}:\d{2})$/);
        if(!mx){ await reply('日時の形式がおかしいよ！例: `2026-04-10 15:30`'); return; }
        const t=new Date(`${mx[1]}T${mx[2]}:00+09:00`);
        await dbQuery('INSERT INTO alarms (room_id,discord_channel_id,scheduled_time,message,created_by) VALUES ($1,$2,$3,$4,$5)',[0,interaction.channelId,t,msg,0]);
        await reply(`⏰ アラームを設定したよ！\n**${t.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}** に「${msg}」を送信するね`); return;
      }

      // ── miaq ──

      // ── room_info ──

      // ━━ 以下、管理者専用 ━━

      // ── clear ──
      if(cmd==='clear'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        const cnt=interaction.options.getInteger('count');
        const fetched=await interaction.channel.messages.fetch({limit:cnt});
        const del=fetched.filter(m=>(Date.now()-m.createdTimestamp)<14*24*60*60*1000);
        if(!del.size){ await reply('削除できるメッセージがないよ（14日以上前は削除不可）'); return; }
        await interaction.channel.bulkDelete(del,true);
        await reply(`${del.size}件のメッセージを削除したよ！`, {title:'削除完了', color:0xe74c3c}); return;
      }

      // ── prohibit ──
      if(cmd==='prohibit'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        const a=interaction.options.getString('duration'); const mm=a.match(/^(\d+)m$/),hm=a.match(/^(\d+)h$/);
        let s=mm?parseInt(mm[1])*60:hm?parseInt(hm[1])*3600:0;
        if(s<=0||s>10800){ await reply('時間の指定がおかしいよ！5分なら `5m`、3時間なら `3h`（最大3時間）'); return; }
        const ea=new Date(Date.now()+s*1000);
        await dbQuery('INSERT INTO discord_prohibit (channel_id,ends_at) VALUES ($1,$2) ON CONFLICT (channel_id) DO UPDATE SET ends_at=$2',[interaction.channelId,ea]);
        await reply(`**${ea.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}** まで発言禁止にしたよ！`, {title:'発言禁止', color:0xe74c3c}); return;
      }

      // ── release ──
      if(cmd==='release'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        await dbQuery('DELETE FROM discord_prohibit WHERE channel_id=$1',[interaction.channelId]);
        await reply('このチャンネルの発言禁止を解除したよ！', {title:'発言禁止解除', color:0x2ecc71}); return;
      }

      // ── ban ──
      if(cmd==='ban'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const target=interaction.options.getUser('user');
        const reason=interaction.options.getString('reason')||'理由なし';
        try{
          await interaction.guild.members.ban(target.id,{reason:`${interaction.user.tag}: ${reason}`});
          await reply(`<@${target.id}>（${target.tag}）をBANしたよ\n理由: ${reason}`,{title:'BAN完了',color:0xe74c3c});
          // DMに通知
          target.send(`**${interaction.guild.name}** からBANされたよ\n理由: ${reason}`).catch(()=>{});
          // 管理者チャンネルにログ
          const adminChId=await getGuildChannel(interaction.guild.id,'admin');
          if(adminChId){const ch=interaction.guild.channels.cache.get(adminChId);if(ch)ch.send({embeds:[{title:'BAN実行',description:`対象: <@${target.id}>（${target.tag}）\n理由: ${reason}\n実行者: ${interaction.user.tag}`,color:0xe74c3c,footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}}]}).catch(()=>{});}
        }catch(e){ await replyErr(`BANに失敗したよ: ${e.message}`); }
        return;
      }

      // ── unban ──
      if(cmd==='unban'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const userId=interaction.options.getString('user-id');
        try{
          await interaction.guild.members.unban(userId);
          await reply(`ID:${userId} のBANを解除したよ`,{title:'BAN解除',color:0x2ecc71});
          const adminChId=await getGuildChannel(interaction.guild.id,'admin');
          if(adminChId){const ch=interaction.guild.channels.cache.get(adminChId);if(ch)ch.send({embeds:[{title:'BAN解除',description:`対象ID: ${userId}\n実行者: ${interaction.user.tag}`,color:0x2ecc71,footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}}]}).catch(()=>{});}
        }catch(e){ await replyErr(`BAN解除に失敗したよ: ${e.message}`); }
        return;
      }

      // ── blacklist ──
      if(cmd==='blacklist'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        try{
          const bans=await interaction.guild.bans.fetch();
          if(!bans.size){ await reply('このサーバーのBANリストは空だよ',{title:'BANリスト'}); return; }
          const list=bans.map(b=>`・${b.user.tag}（${b.user.id}）${b.reason?` - ${b.reason}`:''}`).slice(0,20).join('\n');
          await reply(list+(bans.size>20?`\n…他${bans.size-20}件`:''),{title:`BANリスト（${bans.size}件）`});
        }catch(e){ await replyErr(`BANリスト取得に失敗したよ: ${e.message}`); }
        return;
      }

      // ── kick ──
      if(cmd==='kick'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const target=interaction.options.getUser('user');
        const reason=interaction.options.getString('reason')||'理由なし';
        try{
          const member=await interaction.guild.members.fetch(target.id).catch(()=>null);
          if(!member){ await replyErr('そのユーザーはこのサーバーにいないみたい'); return; }
          await member.kick(`${interaction.user.tag}: ${reason}`);
          await reply(`<@${target.id}>（${target.tag}）をキックしたよ\n理由: ${reason}`,{title:'キック完了',color:0xe74c3c});
          // DMに通知
          target.send(`**${interaction.guild.name}** からキックされたよ\n理由: ${reason}`).catch(()=>{});
          // 管理者チャンネルにログ
          const adminChId=await getGuildChannel(interaction.guild.id,'admin');
          if(adminChId){const ch=interaction.guild.channels.cache.get(adminChId);if(ch)ch.send({embeds:[{title:'キック実行',description:`対象: <@${target.id}>（${target.tag}）\n理由: ${reason}\n実行者: ${interaction.user.tag}`,color:0xe74c3c,footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}}]}).catch(()=>{});}
        }catch(e){ await replyErr(`キックに失敗したよ: ${e.message}`); }
        return;
      }

      // ── mute ──
      if(cmd==='mute'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const target=interaction.options.getUser('user');
        const minutes=interaction.options.getInteger('minutes')||30;
        try{
          const member=await interaction.guild.members.fetch(target.id).catch(()=>null);
          if(!member){ await replyErr('そのユーザーはこのサーバーにいないみたい'); return; }
          await member.timeout(minutes*60*1000,`${interaction.user.tag}: タイムアウト`);
          const until=new Date(Date.now()+minutes*60*1000).toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'});
          await reply(`<@${target.id}>（${target.tag}）を**${minutes}分**タイムアウトしたよ\n解除: ${until}`,{title:'タイムアウト完了',color:0xe74c3c});
          // DMに通知
          target.send(`**${interaction.guild.name}** でタイムアウトされたよ（${minutes}分）\n解除: ${until}`).catch(()=>{});
          // 管理者チャンネルにログ
          const adminChId=await getGuildChannel(interaction.guild.id,'admin');
          if(adminChId){const ch=interaction.guild.channels.cache.get(adminChId);if(ch)ch.send({embeds:[{title:'タイムアウト実行',description:`対象: <@${target.id}>（${target.tag}）\n時間: ${minutes}分\n実行者: ${interaction.user.tag}`,color:0xe74c3c,footer:{text:new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}}]}).catch(()=>{});}
        }catch(e){ await replyErr(`タイムアウトに失敗したよ: ${e.message}`); }
        return;
      }

      // ── fever ──

      // ── ng_add ──
      // ── dictionary_list ──
      if(cmd==='dictionary-list'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const page=Math.max(1,interaction.options.getInteger('page')||1);
        const r=await dbQuery('SELECT word,reading FROM voice_dictionary WHERE guild_id=$1 ORDER BY created_at',[interaction.guild.id]);
        if(!r.rows.length){await reply('辞書は空だよ',{title:'読み上げ辞書一覧'});return;}
        const perPage=5,totalPages=Math.ceil(r.rows.length/perPage);
        const items=r.rows.slice((page-1)*perPage,page*perPage);
        await reply(items.map(i=>`**${i.word}** → ${i.reading}`).join('\n'),{title:`読み上げ辞書一覧（${page}/${totalPages}ページ）`,color:0x7289da});
        return;
      }
      // ── dictionary_remove ──
      if(cmd==='dictionary-remove'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const keyword=interaction.options.getString('keyword');
        const r=await dbQuery('DELETE FROM voice_dictionary WHERE guild_id=$1 AND (word=$2 OR reading=$2) RETURNING word,reading',[interaction.guild.id,keyword]);
        if(!r.rows.length){await replyErr(`「${keyword}」に一致する辞書エントリは見つからなかったよ`);return;}
        await reply(`「${r.rows[0].word}」→「${r.rows[0].reading}」を辞書から削除したよ`,{title:'辞書削除完了',color:0xe74c3c});
        return;
      }
      // ── pitch / speed / intonation ──
      if(cmd==='pitch'||cmd==='speed'||cmd==='intonation'){
        const value=interaction.options.getNumber('value');
        const col=cmd;
        const isDM=!interaction.guild;
        const scope=isDM?'user':'user'; // DM/サーバー問わずユーザー設定を更新（仕様: ユーザー優先）
        const targetId=interaction.user.id;
        // ただしサーバー内で実行した場合は「個人設定が無ければサーバー設定」のため、明示的に両方使い分ける
        if(isDM){
          await dbQuery(`INSERT INTO voice_settings (scope,target_id,${col}) VALUES ('user',$1,$2) ON CONFLICT (scope,target_id) DO UPDATE SET ${col}=$2,updated_at=NOW()`,[targetId,value]);
          await reply(`あなたの${col}を**${value}**に設定したよ（個人設定）`,{title:'設定変更',color:0x2ecc71});
        } else {
          await dbQuery(`INSERT INTO voice_settings (scope,target_id,${col}) VALUES ('guild',$1,$2) ON CONFLICT (scope,target_id) DO UPDATE SET ${col}=$2,updated_at=NOW()`,[interaction.guild.id,value]);
          await reply(`このサーバーの${col}を**${value}**に設定したよ（個人設定がある人はそちらが優先されるよ）`,{title:'設定変更',color:0x2ecc71});
        }
        return;
      }
      // ── speaker_list ──
      // ── discord_ng_add ──
      // ── ng（サブコマンド: add/list/remove/exclude/warning-reset） ──
      if(cmd==='ng'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const sub=interaction.options.getSubcommand();
        if(sub==='add'){
          const raw=interaction.options.getString('pattern');
          const isRegex=interaction.options.getBoolean('is-regex')||false;
          const patterns=isRegex?[raw]:raw.split(/[\s,，、]+/).map(p=>p.trim()).filter(Boolean);
          if(isRegex){try{new RegExp(raw);}catch{await replyErr('正規表現の書式が正しくないよ');return;}}
          const added=[],skipped=[];
          for(const p of patterns){
            const r=await dbQuery('INSERT INTO discord_ng_words (guild_id,pattern,is_regex) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING pattern',[interaction.guild.id,p,isRegex]);
            r.rowCount>0?added.push(p):skipped.push(p);
          }
          const msg=[];
          if(added.length) msg.push(`「${added.join('」「')}」を登録したよ！${isRegex?' (正規表現)':''}`);
          if(skipped.length) msg.push(`「${skipped.join('」「')}」は既に登録済みだよ`);
          await reply(msg.join('\n')||'登録したよ',{title:'NGワード登録',color:0xe74c3c});return;
        }
        if(sub==='list'){
          const r=await dbQuery('SELECT id,pattern,is_regex FROM discord_ng_words WHERE guild_id=$1 ORDER BY id',[interaction.guild.id]);
          const ex=await dbQuery('SELECT channel_id FROM discord_ng_exclude_channels WHERE guild_id=$1',[interaction.guild.id]);
          const exu=await dbQuery('SELECT user_id FROM discord_punish_exempt WHERE guild_id=$1',[interaction.guild.id]);
          const exuList=exu.rows.map(row=>`<@${row.user_id}>`).join(' ')||'なし';
          if(!r.rowCount){await reply(`NGワードはまだないよ\n\n**処罰除外ユーザー：** ${exuList}`,{title:'NGワード一覧'});return;}
          const list=r.rows.map(row=>`ID:${row.id} ${row.is_regex?'[正規表現]':''} \`${row.pattern}\``).join('\n');
          const exList=ex.rows.map(row=>`<#${row.channel_id}>`).join(' ')||'なし';
          await reply(`${list}\n\n**除外チャンネル：** ${exList}\n**処罰除外ユーザー：** ${exuList}`,{title:'NGワード一覧'});return;
        }
        if(sub==='remove'){
          const id=interaction.options.getInteger('id');
          const r=await dbQuery('DELETE FROM discord_ng_words WHERE id=$1 AND guild_id=$2 RETURNING pattern',[id,interaction.guild.id]);
          if(!r.rowCount){await replyErr(`ID:${id} のNGワードは見つからなかったよ`);return;}
          await reply(`「${r.rows[0].pattern}」を削除したよ`,{title:'NGワード削除',color:0x2ecc71});return;
        }
        if(sub==='exclude'){
          const chId=interaction.channelId;
          const ex=await dbQuery('SELECT 1 FROM discord_ng_exclude_channels WHERE guild_id=$1 AND channel_id=$2',[interaction.guild.id,chId]);
          if(ex.rowCount>0){
            await dbQuery('DELETE FROM discord_ng_exclude_channels WHERE guild_id=$1 AND channel_id=$2',[interaction.guild.id,chId]);
            await reply('このチャンネルの除外設定を解除したよ',{title:'除外解除',color:0x2ecc71});
          }else{
            await dbQuery('INSERT INTO discord_ng_exclude_channels (guild_id,channel_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[interaction.guild.id,chId]);
            await reply('このチャンネルをNGワードチェックから除外したよ',{title:'除外設定',color:0xf39c12});
          }
          return;
        }
        if(sub==='exempt'){
          const target=interaction.options.getUser('user');
          const ex=await dbQuery('SELECT 1 FROM discord_punish_exempt WHERE guild_id=$1 AND user_id=$2',[interaction.guild.id,target.id]);
          if(ex.rowCount>0){
            await dbQuery('DELETE FROM discord_punish_exempt WHERE guild_id=$1 AND user_id=$2',[interaction.guild.id,target.id]);
            await reply(`<@${target.id}> の処罰除外を解除したよ`,{title:'処罰除外 解除',color:0x2ecc71});
          }else{
            await dbQuery('INSERT INTO discord_punish_exempt (guild_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[interaction.guild.id,target.id]);
            await reply(`<@${target.id}> を処罰（タイムアウト/BAN）の対象から除外したよ\nNGワードの削除と警告は今まで通り行うよ`,{title:'処罰除外 設定',color:0xf39c12});
          }
          return;
        }
        if(sub==='warning-reset'){
          const target=interaction.options.getUser('user');
          await dbQuery('UPDATE discord_warnings SET count=0,updated_at=NOW() WHERE guild_id=$1 AND user_id=$2',[interaction.guild.id,target.id]);
          await reply(`<@${target.id}> の警告回数をリセットしたよ`,{title:'警告リセット',color:0x2ecc71});return;
        }
        return;
      }
      // ── discord_warning_reset ──
      // ── server_status ──
      // ── role-panel ──
      if(cmd==='role-panel'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const title=interaction.options.getString('title')||'ロール選択';
        const opts=[];
        for(let i=1;i<=24;i++){
          const r=interaction.options.getRole(`role${i}`);
          if(r)opts.push({label:r.name,value:r.id});
        }
        if(!opts.length){await replyErr('ロールを最低1つ指定してね');return;}
        const {ActionRowBuilder,StringSelectMenuBuilder}=require('discord.js');
        const menu=new StringSelectMenuBuilder().setCustomId('role_panel_select').setPlaceholder('ロールを選択してね（複数選択可）').setMinValues(0).setMaxValues(opts.length).addOptions(opts);
        await interaction.channel.send({embeds:[{title,description:'以下からロールを選択してね',color:0x7289da}],components:[new ActionRowBuilder().addComponents(menu)]});
        await reply('ロールパネルを作成したよ！',{color:0x2ecc71});return;
      }

      // ── verify ──
      if(cmd==='verify'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const role=interaction.options.getRole('role');
        const title=interaction.options.getString('title')||'認証';
        const desc=interaction.options.getString('description')||'ボタンを押して認証してね';
        const {ActionRowBuilder,ButtonBuilder,ButtonStyle}=require('discord.js');
        const btn=new ButtonBuilder().setCustomId(`verify_btn:${role.id}`).setLabel('認証する').setStyle(ButtonStyle.Success);
        await interaction.channel.send({embeds:[{title,description:desc,color:0x2ecc71}],components:[new ActionRowBuilder().addComponents(btn)]});
        await reply('認証パネルを作成したよ！',{color:0x2ecc71});return;
      }

      if(cmd==='server-status'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        await reply('サーバー概要カテゴリを作成中…少し待ってね',{title:'Server Status',color:0x7289da});
        await ensureServerStatusChannels(interaction.guild);
        await updateServerStatus(interaction.guild);
        await interaction.editReply({embeds:[{title:'Server Status',description:'サーバー概要カテゴリを作成して1分毎に更新するよ！',color:0x2ecc71}],content:''});
        return;
      }

      // ── チャンネル設定コマンド ──
      const CH_CMD_MAP = {
        'eew': {label:'地震情報', type:'eew'},
        'nhk': {label:'NHK速報', type:'nhk'},
        'report-channel': {label:'報告されたメッセージの送信先', type:'report'},
        'join-notice': {label:'入室通知', type:'join_notice'},
        'leveling': {label:'レベルアップ通知', type:'leveling'},
        'chatwork': {label:'Chatwork連携', type:'chatwork'},
        'bbs': {label:'掲示板連携', type:'bbs'},
        'admin': {label:'管理者', type:'admin'},
        'log': {label:'ログ', type:'log'},
      };
      // ── eew-test ──
      if(cmd==='eew-test'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const lat = interaction.options.getNumber('lat');
        const lng = interaction.options.getNumber('lng');
        const mag = interaction.options.getNumber('magnitude');
        const depth = interaction.options.getNumber('depth') ?? 10;
        await reply(`緊急地震速報テスト地図を生成中…\nM${mag} 深さ${depth}km (${lat}, ${lng})`,{title:'⚠️ EEWテスト',color:0xFFD700});
        const png = await generateEewTestMapPng(lat, lng, mag, depth);
        if(png){
          const { AttachmentBuilder:AB2 } = require('discord.js');
          const att = new AB2(png, {name:'eew_test.png'});
          await interaction.editReply({
            embeds:[{
              title:'⚠️ 緊急地震速報（テスト）',
              description:`M**${mag}** 深さ**${depth}km** (${lat}, ${lng})\n-# これはテストです。実際の地震ではありません。`,
              color:0xFFD700,
              image:{url:'attachment://eew_test.png'}
            }],
            files:[att],
            content:''
          });
        } else {
          await replyErr('地図の生成に失敗したよ（canvasパッケージを確認してね）');
        }
        return;
      }

      // ── join（集合コマンド） ──
      // ── contact-role / contact-role-remove / contact-role-list ──
      if(cmd==='contact-role'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const sub=interaction.options.getSubcommand();
        if(sub==='add'){
          const role=interaction.options.getRole('role');
          await dbQuery('INSERT INTO contact_roles (guild_id,role_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',[interaction.guild.id,role.id]);
          await reply(`<@&${role.id}> を問い合わせチャンネルの管理者ロールに追加したよ`,{title:'ロール追加',color:0x2ecc71});return;
        }
        if(sub==='remove'){
          const role=interaction.options.getRole('role');
          const r=await dbQuery('DELETE FROM contact_roles WHERE guild_id=$1 AND role_id=$2 RETURNING role_id',[interaction.guild.id,role.id]);
          if(!r.rowCount){await replyErr('そのロールは設定されていないよ');return;}
          await reply(`<@&${role.id}> を管理者ロールから削除したよ`,{title:'ロール削除',color:0xe74c3c});return;
        }
        if(sub==='list'){
          const r=await dbQuery('SELECT role_id FROM contact_roles WHERE guild_id=$1 ORDER BY id',[interaction.guild.id]);
          if(!r.rowCount){await reply('管理者ロールはまだ設定されていないよ',{title:'問い合わせ管理者ロール一覧'});return;}
          await reply(r.rows.map(row=>`<@&${row.role_id}>`).join('\n'),{title:'問い合わせ管理者ロール一覧',color:0x7289da});return;
        }
        return;
      }

      // ── contact ──
      if(cmd==='contact'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const msg = interaction.options.getString('message');

        // 管理者用カテゴリを取得（/adminで設定したチャンネルの親カテゴリ）
        const adminChId = await getGuildChannel(interaction.guild.id, 'admin');
        const adminCh = adminChId ? interaction.guild.channels.cache.get(adminChId) : null;
        const categoryId = adminCh?.parentId || null;

        // 管理者ロール一覧を取得
        const rolesR = await dbQuery('SELECT role_id FROM contact_roles WHERE guild_id=$1',[interaction.guild.id]);
        const adminRoleIds = rolesR.rows.map(r=>r.role_id);

        // チャンネル名生成（Discordは100文字まで、使えない文字はハイフンに置換）
        const cleanMsg = msg
          .replace(/[\s\u3000]+/g, '-')          // 空白→ハイフン
          .replace(/[^\w\u30a0-\u30ff\u3041-\u309f\u4e00-\u9fff\uff00-\uffefー-]/g, '')  // 使えない文字を削除
          .replace(/-+/g, '-')
          .replace(/^-|-$/g, '')
          .substring(0, 96);
        const chName = cleanMsg.length < msg.replace(/\s/g,'').length && msg.length > 96
          ? cleanMsg.substring(0, 92) + '略'
          : (cleanMsg || 'contact');

        // 権限設定: @everyone非表示、本人・管理者ロール・bot閲覧可
        const { PermissionsBitField, ChannelType } = require('discord.js');
        // ロールキャッシュを最新化して存在するロールIDのみ使用
        await interaction.guild.roles.fetch();
        const validRoleIds = adminRoleIds.filter(rid => interaction.guild.roles.cache.has(rid));
        const overwrites = [
          {id: interaction.guild.roles.everyone.id, deny: [PermissionsBitField.Flags.ViewChannel]},
          {id: interaction.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages]},
          {id: discordClient.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages]},
          ...validRoleIds.map(rid=>({id:rid, allow:[PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages]})),
        ];

        const newCh = await interaction.guild.channels.create({
          name: chName,
          type: ChannelType.GuildText,
          parent: categoryId||undefined,
          permissionOverwrites: overwrites,
          reason: `問い合わせ: ${interaction.user.tag}`,
        });

        // チャンネルに内容を投稿
        await newCh.send({embeds:[{
          title: '📬 問い合わせ',
          description: msg,
          color: 0xf39c12,
          author: {name:`${interaction.user.tag}（${interaction.member.displayName}）`, icon_url:interaction.user.displayAvatarURL()},
          footer: {text: new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})},
        }]});
        await newCh.send(`<@${interaction.user.id}>${adminRoleIds.map(r=>`<@&${r}>`).join('')}`);

        await reply(`問い合わせチャンネルを作成したよ！ <#${newCh.id}> で管理者と話せるよ`,{title:'問い合わせ受付',color:0x2ecc71});
        return;
      }

      // ── event ──
      if(cmd==='event'){
        const sub=interaction.options.getSubcommand();
        if(sub==='add'){
          if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
          const date=interaction.options.getString('date'),content=interaction.options.getString('content');
          if(!/^\d{2}-\d{2}$/.test(date)){await replyErr('日付はMM-DD形式で入力してね（例: 06-15）');return;}
          await dbQuery('INSERT INTO events (event_date,content) VALUES ($1,$2) ON CONFLICT DO NOTHING',[date,content]);
          await reply(`**${date}** に「${content}」を登録したよ！`,{title:'イベント登録完了',color:0x2ecc71});return;
        }
        if(sub==='list'){
          const date=interaction.options.getString('date')||(()=>{const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));return `${String(jst.getMonth()+1).padStart(2,'0')}-${String(jst.getDate()).padStart(2,'0')}`;})();
          const r=await dbQuery('SELECT id,content FROM events WHERE event_date=$1 ORDER BY created_at',[date]);
          if(!r.rows.length){await reply(`**${date}** にイベントはないよ`,{title:'イベント一覧'});return;}
          await reply(r.rows.map(row=>`ID:${row.id} ${row.content}`).join('\n'),{title:`${date} のイベント一覧`,color:0x7289da});return;
        }
        if(sub==='delete'){
          if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
          const id=interaction.options.getInteger('id');
          const r=await dbQuery('DELETE FROM events WHERE id=$1 RETURNING event_date,content',[id]);
          if(!r.rows.length){await replyErr(`ID:${id} のイベントは見つからなかったよ`);return;}
          await reply(`「${r.rows[0].content}」（${r.rows[0].event_date}）を削除したよ`,{title:'イベント削除完了',color:0xe74c3c});return;
        }
        return;
      }

      // ── chunithm-info ──
      if(cmd==='chunithm-info'){
        await loadChunithmSongs();
        if(!chunithmSongs.length){await replyErr('楽曲データを取得できなかったよ。少し待ってからもう一度試してね');return;}
        const song=findChunithmSong(interaction.options.getString('music'));
        if(!song){await replyErr('その楽曲は見つからなかったよ。候補から選んでね');return;}
        const diff=interaction.options.getString('difficulty');
        const embed=buildChunithmEmbed(song,diff);
        if(!embed){await replyErr(`**${song.title}** には ${diff} の譜面がないよ`);return;}
        await interaction.editReply({embeds:[embed],content:''});
        return;
      }

      // ── ongeki-info ──
      if(cmd==='ongeki-info'){
        await loadOngekiSongs();
        if(!ongekiSongs.length){await replyErr('楽曲データを取得できなかったよ。少し待ってからもう一度試してね');return;}
        const song=findOngekiSong(interaction.options.getString('music'));
        if(!song){await replyErr('その楽曲は見つからなかったよ。候補から選んでね');return;}
        const diff=interaction.options.getString('difficulty');
        const embed=buildOngekiEmbed(song,diff);
        if(!embed){await replyErr(`**${song.meta.title}** には ${diff} の譜面がないよ`);return;}
        await interaction.editReply({embeds:[embed],content:''});
        return;
      }

      // ── rank ──
      if(cmd==='rank'){
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        if(!(await getGuildChannel(interaction.guild.id,'leveling'))){await replyErr('このサーバーではレベリングが有効になっていないよ。管理者が /leveling でレベルアップ通知チャンネルを設定すると使えるよ');return;}
        const r=await dbQuery('SELECT xp,level FROM discord_levels WHERE guild_id=$1 AND user_id=$2',[interaction.guild.id,interaction.user.id]);
        if(!r.rowCount){await reply('まだXPがないよ！メッセージを送るとXPが貯まるよ',{title:'ランク',color:0x7289da});return;}
        const {xp,level}=r.rows[0];
        const nextXp=totalXpForLevel(level+1);
        const curXp=totalXpForLevel(level);
        const lrr=getRoleForLevel(level);
        await reply(`レベル: **${level}**${lrr?`（<@&${lrr.roleId}>）`:''}\nXP: **${xp}** / ${nextXp}（次のレベルまで ${nextXp-xp} XP）`,{title:`${interaction.member.displayName} のランク`,color:0xf1c40f});
        return;
      }

      if(cmd==='fabrication'){
        if(!isAdmin){ await replyErr('管理者しか実行できないコマンドだよ！'); return; }
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const target = interaction.options.getUser('user');
        const contents = interaction.options.getString('contents');
        const logChId = await getGuildChannel(interaction.guild.id, 'log');
        if(!logChId){ await replyErr('ログチャンネルが設定されていないよ（/logで設定してね）'); return; }
        const logCh = interaction.guild.channels.cache.get(logChId);
        if(!logCh){ await replyErr('ログチャンネルが見つからないよ'); return; }
        await logCh.send({embeds:[{
          description: contents,
          color: 0x2d2d2d,
          author: {name:`${target.tag} (#${interaction.channel?.name||''})`, icon_url: target.displayAvatarURL()},
          footer: {text: new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}
        }]});
        await replyErr('送信したよ');
        return;
      }

      if(cmd==='leave'){
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        try{
          const { getVoiceConnection } = require('@discordjs/voice');
          const connection = getVoiceConnection(interaction.guild.id);
          if(!connection){ await replyErr('ボイスチャンネルに参加してないよ'); return; }
          connection.destroy();
          await reply('ボイスチャンネルから退出したよ',{title:'VC退出',color:0x95a5a6});
        }catch(e){ await replyErr(`退出に失敗したよ: ${e.message}`); }
        return;
      }

      if(cmd==='join'){
        if(!interaction.guild){ await replyErr('サーバー内でのみ使えるよ'); return; }
        const timeStr = interaction.options.getString('time');
        // 時間パース（3h30m, 30m, 1h, 90m等）
        let totalMs = 0;
        const hm = timeStr.match(/(?:(\d+)h)?(?:(\d+)m)?/);
        if(hm){ const h=parseInt(hm[1]||0),m2=parseInt(hm[2]||0); totalMs=(h*60+m2)*60*1000; }
        if(!totalMs){ await replyErr('時間の形式が正しくないよ（例: 3h30m, 30m, 1h）'); return; }

        // 実行者のVCチャンネルを確認
        const member = await interaction.guild.members.fetch(interaction.user.id).catch(()=>null);
        const vc = member?.voice?.channel;
        if(!vc){ await replyErr('先にボイスチャンネルに入ってから実行してね'); return; }

        try{
          const voiceMod = require('@discordjs/voice');
          const {joinVoiceChannel, entersState, VoiceConnectionStatus} = voiceMod;
          const connection = joinVoiceChannel({
            channelId: vc.id,
            guildId: interaction.guild.id,
            adapterCreator: interaction.guild.voiceAdapterCreator,
            selfDeaf: true,
          });
          await entersState(connection, VoiceConnectionStatus.Ready, 15000);

          const label = timeStr.replace(/(\d+)h/,'$1時間').replace(/(\d+)m/,'$1分');
          const unixEnd = Math.floor((Date.now()+totalMs)/1000);
          await reply(`**${vc.name}** に参加したよ！\n**${label}後**（<t:${unixEnd}:t>）に退出するね`,{title:'VC参加',color:0x2ecc71});

          // 指定時間後に退出
          setTimeout(()=>{
            try{ connection.destroy(); }catch{}
            interaction.channel.send({embeds:[{
              title:'VC退出',
              description:`**${vc.name}** から退出したよ（${label}経過）`,
              color:0x95a5a6
            }]}).catch(()=>{});
          }, totalMs);
        }catch(e){
          await replyErr(`VCへの参加に失敗したよ…\n${e.message}\n（@discordjs/voiceがインストールされているか確認してね）`);
        }
        return;
      }

      // ── youtube-notice ──
      if(cmd==='youtube-notice'){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const ytChId = interaction.options.getString('channel-id');
        if(!ytChId.startsWith('UC')){await replyErr('チャンネルIDはUCから始まる形式で入力してね');return;}
        if(!BOT_BASE_URL){await replyErr('BOT_BASE_URL環境変数が未設定だよ（RenderのURLを設定してね）');return;}

        // 既存チェック（同じチャンネル×このDiscordチャンネル）
        const existing = await dbQuery(
          'SELECT 1 FROM youtube_subscriptions WHERE channel_id=$1 AND platform=$2 AND destination_id=$3',
          [ytChId, 'discord', interaction.channelId]);
        if(existing.rowCount > 0){
          await replyErr(`このYouTubeチャンネルは既にこのDiscordチャンネルに登録済みだよ`);
          return;
        }

        // チャンネル名取得
        const ytChName = await fetchYoutubeChannelName(ytChId);

        // DBに登録（まず保存してからWebSub購読）
        const alreadySubed = await dbQuery('SELECT 1 FROM youtube_subscriptions WHERE channel_id=$1', [ytChId]);
        await dbQuery(
          'INSERT INTO youtube_subscriptions (channel_id, platform, destination_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
          [ytChId, 'discord', interaction.channelId]);

        // 初めての購読ならWebSubリクエスト送信
        let websubOk = true;
        if(!alreadySubed.rowCount) websubOk = await subscribeYoutube(ytChId);
        const note = websubOk ? '' : '\n⚠️ WebSub購読リクエストの送信に失敗したよ。1分後に自動リトライするよ';
        await reply(`**${ytChName}** の動画通知をこのチャンネルに設定したよ！\nYouTubeからの確認が完了したら通知が届くよ${note}`,{title:'YouTube通知設定',color:0xff0000});
        return;
      }

      if(CH_CMD_MAP[cmd]){
        if(!isAdmin){await replyErr('管理者しか実行できないコマンドだよ！');return;}
        if(!interaction.guild){await replyErr('サーバー内でのみ使えるよ');return;}
        const def = CH_CMD_MAP[cmd];
        await setGuildChannel(interaction.guild.id, def.type, interaction.channelId);
        await reply(`このチャンネルを**${def.label}チャンネル**に設定したよ！`,{title:'チャンネル設定',color:0x2ecc71});
        return;
      }

      await reply('不明なコマンドだよ', {color:0xe74c3c});
    } catch(e){
      console.error('[Discord] コマンドエラー:',e.message);
      try{ if(!interaction.replied&&!interaction.deferred) await interaction.reply('エラーが発生したよ'); else await reply('エラーが発生したよ'); } catch{}
    }
  });

  // Discord → Chatwork転送 + 投稿規制 + メッセージ反応
  discordClient.on(Events.MessageCreate, async(message)=>{
    try{
      // 自分自身（このbot）のメッセージは全てスキップ
      if(message.author.id === DISCORD_BOT_USER_ID) return;
      if(message.author.id === discordClient.user?.id) return;

      const content = message.content || '';
      if(!content && !(message.attachments && message.attachments.size>0)) return;

      const isDM = !message.guild;
      const isAdmin = isDM ? false : (message.member?.permissions?.has(PermissionFlagsBits.ManageMessages)||false);
      const trimmed = content.trim();

      // ━━ メッセージ反応（公開チャンネルのみ。DMは除外。どのサーバーでも動く） ━━
      // プライベートチャンネル判定: @everyoneがViewChannelを持っていないチャンネルは非公開
      const isPublicChannel = !isDM && message.guild && (() => {
        const everyonePerms = message.channel.permissionsFor(message.guild.roles.everyone);
        return everyonePerms?.has(PermissionFlagsBits.ViewChannel) ?? false;
      })();

      if(isPublicChannel){
        // おみくじは、有効にしたサーバーだけで反応する（初期設定は無効）。おやすみ・おはよう・ゆゆゆは今までどおり
        const omikujiTrigger = trimmed === 'おみくじ' || /^おみくじ(\d+)連$/.test(trimmed);
        if(omikujiTrigger && await isFeatureEnabled(message.guild.id,'omikuji')){
        if(trimmed === 'おみくじ'){
          await message.reply(`おみくじの結果は…\n**${CW.drawOmikuji()}**\nだよっ！`).catch(()=>{});
        }
        {
          const m = trimmed.match(/^おみくじ(\d+)連$/);
          if(m){
            const n = Math.min(parseInt(m[1]), 10000);
            if(n >= 1){
              const rs = Array.from({length:n}, ()=>CW.drawOmikuji());
              await message.reply(`おみくじ${n}連（大凶99%版）の結果は…\n**${CW.summarizeOmikuji(rs)}**\nだよっ！`).catch(()=>{});
            }
          }
        }
        }
        if(trimmed === 'おやすみ') await message.reply('おやすみ！').catch(()=>{});
        if(trimmed === 'おはよう') await message.reply('おはよう！').catch(()=>{});
        if(trimmed === 'ゆゆゆ'){
          const yid = process.env.YUYUYU_DISCORD_ID || '';
          const mention = yid ? `<@${yid}>` : '@shiratama_kotone';
          await message.reply(`${mention} ゆゆゆ\n${message.author.username}に呼ばれてるよっ！`).catch(()=>{});
        }
      }

      // ━━ サーバー内: メッセージ数集計・XP加算（/leveling設定済みのサーバーのみ）・NGワードチェック・投稿規制（すべてのサーバー） ━━
      if(!isDM && !message.author.bot){
        // 総メッセージ数カウントアップ
        dbQuery(`INSERT INTO discord_message_counts (guild_id,count) VALUES ($1,1)
          ON CONFLICT (guild_id) DO UPDATE SET count=discord_message_counts.count+1`,
          [message.guild.id]).catch(()=>{});

        // XP加算
        addDiscordXp(message.member, message.guild.id).catch(()=>{});

        // Discord NGワードチェック（全サーバー対象）
        await checkDiscordNgWords(message).catch(()=>{});
        // メッセージが削除されていたら後続処理をスキップ
        if(!message.channel) return;

        if(!isAdmin){
          const pr=await dbQuery('SELECT ends_at FROM discord_prohibit WHERE channel_id=$1 AND ends_at>NOW()',[message.channel.id]);
          if(pr.rowCount>0){
            await message.delete().catch(()=>{});
            const w=await message.channel.send(`<@${message.author.id}> 現在このチャンネルは発言禁止中だよ！`).catch(()=>null);
            if(w)setTimeout(()=>w.delete().catch(()=>{}),5000);
            return;
          }
        }
      }
      // ━━ Chatwork連携チャンネルのみ: CW転送（全ユーザー・全bot対象） ━━
      // /chatwork で設定したチャンネルだけがChatworkと連携する
      const bridgeChId = isDM ? null : await getGuildChannel(message.guild.id,'chatwork');
      if(!isDM && bridgeChId && message.channel.id === bridgeChId){
        // 自分のwebhookが送ったメッセージはスキップ（ループ防止）
        // webhookId が一致する場合は無条件でスキップ
        if(DISCORD_WEBHOOK_ID && message.webhookId === DISCORD_WEBHOOK_ID) return;
        // IDベースのフォールバック（念のため）
        if(discordWebhookMsgIds.has(message.id)){ discordWebhookMsgIds.delete(message.id); return; }

        // 日付変更通知メッセージ（sendDailyGreetingが送るもの）はCW転送しない
        if(trimmed.startsWith('日付変更！')) return;

        const name = message.author.bot
          ? (message.author.username || 'Bot')
          : (message.member?.displayName || message.author.username);

        // Discord→CW: 「名前：内容」形式
        const cwMsg = `${name}：${content}`;

        const cwId = await CW.send(DISCORD_BRIDGE_CW_ROOM_ID, cwMsg);
        if(cwId){
          // このCWメッセージIDをキャッシュ（1分間）→CW→Discord転送をスキップさせる
          addCwMsgFromDiscord(cwId);
          if(!message.author.bot){
            await dbQuery('INSERT INTO discord_bridge (cw_message_id,discord_message_id,cw_account_id) VALUES ($1,$2,$3)',
              [String(cwId), message.id, '0']).catch(()=>{});
          }
        }
      }
    } catch(e){ console.error('[Discord] MessageCreate エラー:',e.message); }
  });
  discordClient.on(Events.GuildMemberAdd, handleGuildMemberAdd);

  // 全チャンネルのログをlogチャンネルに送信
  discordClient.on(Events.MessageCreate, async(msg)=>{
    if(msg.author.bot||!msg.guild||msg.author.id===DISCORD_BOT_USER_ID) return;
    try{
      const logChId = await getGuildChannel(msg.guild.id,'log');
      if(!logChId||logChId===msg.channel.id) return;
      const logCh = msg.guild.channels.cache.get(logChId);
      if(!logCh) return;

      // テキスト本文
      const desc = msg.content||'';

      // 添付ファイル
      const attachments = [...msg.attachments.values()];
      const attachLines = attachments.map(a=>`📎 [${a.name}](${a.url})`);

      // スタンプ（スタンプは画像として送信）
      const stickers = [...(msg.stickers?.values()||[])];
      const stickerLines = stickers.map(s=>`🏷️ スタンプ: **${s.name}**`);

      // Embedの説明文を組み立て
      const parts = [];
      if(desc) parts.push(desc);
      if(stickerLines.length) parts.push(stickerLines.join('\n'));
      if(attachLines.length) parts.push(attachLines.join('\n'));
      const description = parts.join('\n') || '(内容なし)';

      // 画像の添付ファイルはembedのimageに表示（最初の1枚）
      const imageAttachment = attachments.find(a=>a.contentType?.startsWith('image/'));
      const embed = {
        description: description.substring(0,4096),
        color: 0x2d2d2d,
        author: {name:`${msg.author.tag} (#${msg.channel.name})`, icon_url:msg.author.displayAvatarURL()},
        footer: {text:`${msg.createdAt.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}`},
      };
      if(imageAttachment) embed.image = {url: imageAttachment.url};

      // スタンプ画像をサムネイルに
      if(stickers.length && stickers[0].format !== 3){ // LOTTIE以外
        const stickerUrl = `https://media.discordapp.net/stickers/${stickers[0].id}.png`;
        embed.thumbnail = {url: stickerUrl};
      }

      await logCh.send({embeds:[embed]});

      // 画像以外の添付ファイルが複数ある場合は追加Embed
      const nonImageAttachments = attachments.filter(a=>!a.contentType?.startsWith('image/'));
      if(nonImageAttachments.length > 0){
        // ファイルのURLリストを追加Embedで
        await logCh.send({
          embeds:[{
            description: nonImageAttachments.map(a=>`📎 [${a.name}](${a.url}) (${Math.round(a.size/1024)}KB)`).join('\n'),
            color:0x444444,
            footer:{text:'添付ファイル'}
          }]
        });
      }
    }catch(e){ console.error('[LOG]',e.message); }
  });

  // メッセージ編集ログ
  // CHUNITHM / オンゲキ 楽曲名のオートコンプリート
  discordClient.on(Events.InteractionCreate, async(interaction)=>{
    if(!interaction.isAutocomplete()) return;
    const name = interaction.commandName;
    if(name!=='chunithm-info' && name!=='ongeki-info') return;
    try{
      const isOngeki = name==='ongeki-info';
      if(isOngeki ? !ongekiSongs.length : !chunithmSongs.length) await (isOngeki?loadOngekiSongs():loadChunithmSongs());
      const found = isOngeki ? searchOngekiSongs(interaction.options.getFocused()) : searchChunithmSongs(interaction.options.getFocused());
      const titleOf = s => isOngeki ? s.meta.title : s.title;
      const artistOf = s => isOngeki ? s.meta.artist : s.artist;
      const titleCount = {};
      for(const s of found) titleCount[titleOf(s)]=(titleCount[titleOf(s)]||0)+1;
      await interaction.respond(found.map(s=>({
        name: (titleCount[titleOf(s)]>1 ? `${titleOf(s)} (${artistOf(s)||''})` : titleOf(s)).substring(0,100),
        value: s.id,
      })));
    }catch(e){ console.error('[楽曲検索] オートコンプリートエラー:', e.message); }
  });

  // メッセージのこっそり報告（コンテキストメニュー）と、報告メッセージのボタン
  discordClient.on(Events.InteractionCreate, async(interaction)=>{
    try{
      if(interaction.isMessageContextMenuCommand() && interaction.commandName===REPORT_CTX_NAME){ await handleMessageReport(interaction); return; }
      if(interaction.isButton() && interaction.customId.startsWith('rpt:')){ await handleReportButton(interaction); }
    }catch(e){ console.error('[報告] リスナーエラー:', e.message); }
  });

  discordClient.on(Events.MessageUpdate, async(oldMsg, newMsg)=>{
    if(!newMsg.guild||newMsg.author?.bot||newMsg.author?.id===DISCORD_BOT_USER_ID) return;
    if(oldMsg.content===newMsg.content) return; // 内容変化なし（embed展開等）はスキップ
    try{
      const logChId = await getGuildChannel(newMsg.guild.id,'log');
      if(!logChId||logChId===newMsg.channel.id) return;
      const logCh = newMsg.guild.channels.cache.get(logChId);
      if(!logCh) return;
      const before = oldMsg.content||'(取得不可)';
      const after = newMsg.content||'(空)';
      await logCh.send({embeds:[{
        description: `**編集前:**\n${before.substring(0,1024)}\n\n**編集後:**\n${after.substring(0,1024)}`,
        color: 0xf39c12,
        author: {name:`${newMsg.author?.tag||'?'} (#${newMsg.channel.name})`, icon_url:newMsg.author?.displayAvatarURL()},
        footer: {text:`編集 | ${new Date().toLocaleString('ja-JP',{timeZone:'Asia/Tokyo'})}`},
      }]});
    }catch(e){ console.error('[LOG編集]',e.message); }
  });

  discordClient.on(Events.InteractionCreate,async(interaction)=>{if(!interaction.isStringSelectMenu()||interaction.customId!=='role_panel_select')return;try{await interaction.deferReply({ephemeral:true});const member=interaction.member,guild=interaction.guild,selected=new Set(interaction.values),allOpts=interaction.component.options.map(o=>o.value),added=[],removed=[];for(const roleId of allOpts){const role=guild.roles.cache.get(roleId);if(!role)continue;const has=member.roles.cache.has(roleId);if(selected.has(roleId)&&!has){await member.roles.add(role).catch(()=>{});added.push(role.name);}else if(!selected.has(roleId)&&has){await member.roles.remove(role).catch(()=>{});removed.push(role.name);}}const lines=[];if(added.length)lines.push(`付与：${added.join('、')}`);if(removed.length)lines.push(`解除：${removed.join('、')}`);await interaction.editReply({embeds:[{title:'ロール更新完了',description:lines.length?lines.join('\n'):'変更なし',color:0x2ecc71}]});}catch(e){console.error('[Discord]ロールパネル:',e.message);try{await interaction.editReply({embeds:[{title:'エラー',description:'ロールの更新に失敗したよ',color:0xe74c3c}]});}catch{}}});
  discordClient.on(Events.InteractionCreate,async(interaction)=>{if(!interaction.isButton()||!interaction.customId.startsWith('verify_btn:'))return;try{await interaction.deferReply({ephemeral:true});const roleId=interaction.customId.split(':')[1],member=interaction.member;if(member.roles.cache.has(roleId)){await interaction.editReply({embeds:[{description:'すでに認証済みだよ！',color:0x2ecc71}]});return;}const role=interaction.guild.roles.cache.get(roleId)||await interaction.guild.roles.fetch(roleId).catch(()=>null);if(!role){await interaction.editReply({embeds:[{description:'ロールが見つからなかったよ',color:0xe74c3c}]});return;}await member.roles.add(role);await interaction.editReply({embeds:[{description:`認証完了！**${role.name}**が付与されたよ！`,color:0x2ecc71}]});}catch(e){console.error('[Discord]認証ボタン:',e.message);try{await interaction.editReply({embeds:[{description:'認証に失敗したよ…',color:0xe74c3c}]});}catch{}}});


  discordClient.login(DISCORD_BOT_TOKEN).catch(e=>console.error('[Discord] ログインエラー:',e.message));
}

// ============================================================
// 地震bot（p2pquake WebSocket）
// ============================================================
const EEW_INTENSITY_COLORS = {
  '1':'#00cfff','2':'#0080ff','3':'#00d000','4':'#ffd700',
  '5弱':'#ff8c00','5強':'#ff4500','6弱':'#cc0000','6強':'#990000','7':'#8b00ff'
};

function intensityColor(intensity) {
  return EEW_INTENSITY_COLORS[intensity] || '#aaaaaa';
}

// Leaflet地図のHTMLを生成
// 市区町村GeoJSONキャッシュ（起動時にダウンロード）
let municipalityGeoJson = null;
async function loadMunicipalityGeoJson() {
  if(municipalityGeoJson) return municipalityGeoJson;
  try{
    const res = await axios.get('https://raw.githubusercontent.com/dataofjapan/land/master/japan.geojson', {timeout:30000});
    municipalityGeoJson = res.data;
    console.log('[EEW] GeoJSON読み込み完了:', municipalityGeoJson.features?.length, '件');
  }catch(e){ console.error('[EEW] GeoJSON読み込みエラー:', e.message); }
  return municipalityGeoJson;
}

function scaleToLabel(scale) {
  if(scale<=10) return '1'; if(scale<=20) return '2'; if(scale<=30) return '3';
  if(scale<=40) return '4'; if(scale<=45) return '5弱'; if(scale<=50) return '5強';
  if(scale<=55) return '6弱'; if(scale<=60) return '6強'; return '7';
}

// 震源距離(km)とMから推定震度を計算（気象庁の簡易式ベース）
function estimateIntensity(distKm, magnitude, depthKm) {
  // 震源距離
  const hypoDist = Math.sqrt(distKm*distKm + depthKm*depthKm);
  if(hypoDist < 1) return '7';
  // 気象庁マグニチュードから推定震度（簡易版）
  // I = 2.606 + 1.313*M - 1.556*log10(hypoDist) - 0.0066*hypoDist
  const I = 2.606 + 1.313*magnitude - 1.556*Math.log10(hypoDist) - 0.0066*hypoDist;
  if(I >= 6.5) return '7';
  if(I >= 6.0) return '6強';
  if(I >= 5.5) return '6弱';
  if(I >= 5.0) return '5強';
  if(I >= 4.5) return '5弱';
  if(I >= 3.5) return '4';
  if(I >= 2.5) return '3';
  if(I >= 1.5) return '2';
  if(I >= 0.5) return '1';
  return null; // 震度1未満
}

// 緯度・経度間の距離(km)計算
function latlngDistKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2-lat1)*Math.PI/180;
  const dLng = (lng2-lng1)*Math.PI/180;
  const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLng/2)**2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

// EEWテスト用地図生成（同心円状の推定震度で都道府県・市を塗り分け）
async function generateEewTestMapPng(epicLat, epicLng, magnitude, depthKm) {
  try {
    const { createCanvas, registerFont } = require('canvas');
    try { registerFont(__dirname+'/HiraKakuProN-W4-AlphaNum-01.otf', {family:'HiraKaku'}); } catch{}
    const FONT_NUM = 'bold 18px "HiraKaku", sans-serif';
    const FONT_SM  = '13px "HiraKaku", sans-serif';
    const W = 1200, H = 900;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    // 各都道府県・市の代表座標と推定震度を計算
    const geo = await loadMunicipalityGeoJson();

    // featureごとに重心座標を計算→距離→推定震度
    const featureIntensity = new Map(); // feature index -> label
    if(geo?.features){
      geo.features.forEach((feat, idx) => {
        const g = feat.geometry; if(!g) return;
        let coords = [];
        if(g.type==='Polygon') coords = g.coordinates[0]||[];
        else if(g.type==='MultiPolygon'){
          let mx=0;
          for(const p of g.coordinates){ if((p[0]||[]).length>mx){mx=(p[0]||[]).length; coords=p[0]||[];} }
        }
        if(!coords.length) return;
        const cx = coords.reduce((s,c)=>s+c[0],0)/coords.length;
        const cy = coords.reduce((s,c)=>s+c[1],0)/coords.length;
        const dist = latlngDistKm(cy, cx, epicLat, epicLng);
        const label = estimateIntensity(dist, magnitude, depthKm);
        featureIntensity.set(idx, label);
      });
    }

    // 自動ズーム（震度1以上の範囲）
    const obs = [];
    if(geo?.features){
      geo.features.forEach((feat, idx) => {
        const label = featureIntensity.get(idx);
        if(!label) return;
        const g = feat.geometry; if(!g) return;
        let coords = [];
        if(g.type==='Polygon') coords = g.coordinates[0]||[];
        else if(g.type==='MultiPolygon'){
          let mx=0;
          for(const p of g.coordinates){ if((p[0]||[]).length>mx){mx=(p[0]||[]).length; coords=p[0]||[];} }
        }
        if(!coords.length) return;
        const cx = coords.reduce((s,c)=>s+c[0],0)/coords.length;
        const cy = coords.reduce((s,c)=>s+c[1],0)/coords.length;
        obs.push({lat:cy, lng:cx});
      });
    }
    let latMin, latMax, lngMin, lngMax;
    if(obs.length > 0){
      latMin = Math.min(...obs.map(p=>p.lat))-0.8; latMax = Math.max(...obs.map(p=>p.lat))+0.8;
      lngMin = Math.min(...obs.map(p=>p.lng))-0.8; lngMax = Math.max(...obs.map(p=>p.lng))+0.8;
    } else {
      latMin=epicLat-4; latMax=epicLat+4; lngMin=epicLng-4; lngMax=epicLng+4;
    }
    latMin=Math.min(latMin,epicLat-0.5); latMax=Math.max(latMax,epicLat+0.5);
    lngMin=Math.min(lngMin,epicLng-0.5); lngMax=Math.max(lngMax,epicLng+0.5);
    const aspect=W/H;
    const latR=latMax-latMin, lngR=lngMax-lngMin;
    if(lngR/latR>aspect){const d=(lngR/aspect-latR)/2;latMin-=d;latMax+=d;}
    else{const d=(latR*aspect-lngR)/2;lngMin-=d;lngMax+=d;}
    const PAD=20;
    const toX=lng=>PAD+(lng-lngMin)/(lngMax-lngMin)*(W-PAD*2);
    const toY=lat=>PAD+(latMax-lat)/(latMax-latMin)*(H-PAD*2);

    ctx.fillStyle='#111111'; ctx.fillRect(0,0,W,H);

    if(geo?.features){
      // 1パス: ポリゴン塗り分け
      geo.features.forEach((feat, idx) => {
        const label = featureIntensity.get(idx);
        ctx.fillStyle = label ? intensityColor(label) : '#3a3a3a';
        ctx.strokeStyle='#1a1a1a'; ctx.lineWidth=0.5;
        const drawRing=coords=>{
          if(!coords.length)return;
          ctx.beginPath(); ctx.moveTo(toX(coords[0][0]),toY(coords[0][1]));
          for(let i=1;i<coords.length;i++)ctx.lineTo(toX(coords[i][0]),toY(coords[i][1]));
          ctx.closePath(); ctx.fill(); ctx.stroke();
        };
        const g=feat.geometry; if(!g)return;
        if(g.type==='Polygon')g.coordinates.forEach(r=>drawRing(r));
        else if(g.type==='MultiPolygon')g.coordinates.forEach(p=>p.forEach(r=>drawRing(r)));
      });

      // 2パス: 都道府県境界
      ctx.strokeStyle='rgba(255,255,255,0.35)'; ctx.lineWidth=1.2;
      const drawnP=new Set();
      for(const feat of geo.features){
        const pref=feat.properties?.nam_ja||feat.properties?.N03_001||'';
        if(drawnP.has(pref))continue; drawnP.add(pref);
        const g=feat.geometry; if(!g)continue;
        const drawB=coords=>{
          if(!coords.length)return;
          ctx.beginPath(); ctx.moveTo(toX(coords[0][0]),toY(coords[0][1]));
          for(let i=1;i<coords.length;i++)ctx.lineTo(toX(coords[i][0]),toY(coords[i][1]));
          ctx.closePath(); ctx.stroke();
        };
        if(g.type==='Polygon')g.coordinates.forEach(r=>drawB(r));
        else if(g.type==='MultiPolygon')g.coordinates.forEach(p=>p.forEach(r=>drawB(r)));
      }

      // 3パス: 震度数字（都道府県単位）
      const drawnLabel=new Set();
      geo.features.forEach((feat, idx) => {
        const pref=feat.properties?.nam_ja||feat.properties?.N03_001||'';
        if(drawnLabel.has(pref))return;
        const label=featureIntensity.get(idx);
        if(!label)return;
        drawnLabel.add(pref);
        const g=feat.geometry; if(!g)return;
        let coords=[];
        if(g.type==='Polygon')coords=g.coordinates[0]||[];
        else if(g.type==='MultiPolygon'){
          let mx=0;
          for(const p of g.coordinates){if((p[0]||[]).length>mx){mx=(p[0]||[]).length;coords=p[0]||[];}}
        }
        if(!coords.length)return;
        const cx=coords.reduce((s,c)=>s+c[0],0)/coords.length;
        const cy=coords.reduce((s,c)=>s+c[1],0)/coords.length;
        const px=toX(cx),py=toY(cy);
        if(px<PAD||px>W-PAD||py<PAD||py>H-PAD)return;
        const bw=26,bh=26;
        ctx.fillStyle=intensityColor(label); ctx.strokeStyle='#ffffff'; ctx.lineWidth=2;
        ctx.fillRect(px-bw/2,py-bh/2,bw,bh); ctx.strokeRect(px-bw/2,py-bh/2,bw,bh);
        ctx.fillStyle='#ffffff'; ctx.font=FONT_NUM;
        ctx.textAlign='center'; ctx.textBaseline='middle';
        ctx.fillText(label,px,py);
        ctx.textAlign='left'; ctx.textBaseline='alphabetic';
      });
    }

    // 震源×印
    const ex=toX(epicLng), ey=toY(epicLat), S=18;
    ctx.strokeStyle='#ffffff'; ctx.lineWidth=7;
    ctx.beginPath();ctx.moveTo(ex-S,ey-S);ctx.lineTo(ex+S,ey+S);ctx.stroke();
    ctx.beginPath();ctx.moveTo(ex+S,ey-S);ctx.lineTo(ex-S,ey+S);ctx.stroke();
    ctx.strokeStyle='#dd2222'; ctx.lineWidth=5;
    ctx.beginPath();ctx.moveTo(ex-S,ey-S);ctx.lineTo(ex+S,ey+S);ctx.stroke();
    ctx.beginPath();ctx.moveTo(ex+S,ey-S);ctx.lineTo(ex-S,ey+S);ctx.stroke();

    // タイトル
    ctx.fillStyle='rgba(0,0,0,0.7)'; ctx.fillRect(0,0,W,32);
    ctx.fillStyle='#FFD700'; ctx.font='bold 16px "HiraKaku", sans-serif';
    ctx.textAlign='left'; ctx.textBaseline='middle';
    ctx.fillText(`⚠️ EEWテスト  M${magnitude}  深さ${depthKm}km  (${epicLat.toFixed(2)}, ${epicLng.toFixed(2)})`, 8, 16);

    return canvas.toBuffer('image/png');
  } catch(e){ console.error('[EEW-TEST] 地図生成エラー:',e.message); return null; }
}

async function generateQuakeMapPng(quake) {
  try {
    const { createCanvas, registerFont } = require('canvas');
    try { registerFont(__dirname+'/HiraKakuProN-W4-AlphaNum-01.otf', {family:'HiraKaku'}); } catch{}
    const FONT_NUM = 'bold 18px "HiraKaku", sans-serif';
    const W = 1200, H = 900;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');

    const points = quake.points||[];
    // 市単位・都道府県単位で最大震度を集計
    const cityMaxScale = {}, prefMaxScale = {};
    for(const p of points){
      if(!p.isObserved || p.scale==null) continue;
      // p.prefが都道府県名（例: "沖縄県"）、p.addrが市区町村+地名（例: "宮古島市城辺福北"）
      const pref = p.pref || '';
      if(pref){ if(prefMaxScale[pref]==null||p.scale>prefMaxScale[pref]) prefMaxScale[pref]=p.scale; }
      // 市名抽出：addrの先頭から「市」で終わる部分を取得
      const addr = p.addr||'';
      const cityMatch = addr.match(/^([^\s]+?市)/);
      if(cityMatch && pref){
        const k = pref+cityMatch[1];
        if(cityMaxScale[k]==null||p.scale>cityMaxScale[k]) cityMaxScale[k]=p.scale;
      }
    }
    const cityLabel={}, prefLabel={};
    for(const [k,v] of Object.entries(cityMaxScale)) cityLabel[k]=scaleToLabel(v);
    for(const [k,v] of Object.entries(prefMaxScale)) prefLabel[k]=scaleToLabel(v);

    const hypo = quake.earthquake?.hypocenter||{};
    const epicLat=hypo.latitude, epicLng=hypo.longitude;

    // 自動ズーム（パディング小さめ）
    const obsPts=points.filter(p=>p.isObserved&&p.lat&&p.lng);
    let latMin,latMax,lngMin,lngMax;
    if(obsPts.length>0){
      latMin=Math.min(...obsPts.map(p=>p.lat))-0.8; latMax=Math.max(...obsPts.map(p=>p.lat))+0.8;
      lngMin=Math.min(...obsPts.map(p=>p.lng))-0.8; lngMax=Math.max(...obsPts.map(p=>p.lng))+0.8;
      if(epicLat){latMin=Math.min(latMin,epicLat-0.5);latMax=Math.max(latMax,epicLat+0.5);}
      if(epicLng){lngMin=Math.min(lngMin,epicLng-0.5);lngMax=Math.max(lngMax,epicLng+0.5);}
    } else if(epicLat&&epicLng){
      latMin=epicLat-3;latMax=epicLat+3;lngMin=epicLng-3;lngMax=epicLng+3;
    } else { latMin=30;latMax=46;lngMin=128;lngMax=146; }
    const aspect=W/H;
    const latR=latMax-latMin, lngR=lngMax-lngMin;
    if(lngR/latR>aspect){const d=(lngR/aspect-latR)/2;latMin-=d;latMax+=d;}
    else{const d=(latR*aspect-lngR)/2;lngMin-=d;lngMax+=d;}

    const PAD=20;
    const toX=lng=>PAD+(lng-lngMin)/(lngMax-lngMin)*(W-PAD*2);
    const toY=lat=>PAD+(latMax-lat)/(latMax-latMin)*(H-PAD*2);

    ctx.fillStyle='#111111'; ctx.fillRect(0,0,W,H);

    const geo=await loadMunicipalityGeoJson();
    if(geo?.features){
      // 1パス: ポリゴン塗り分け（市単位優先、なければ都道府県単位）
      for(const feat of geo.features){
        const props=feat.properties||{};
        const pref=props.nam_ja||props.N03_001||''; const city='';
        const cityKey=pref+city;
        let color='#3a3a3a';
        if(city.endsWith('市') && cityMaxScale[cityKey]!=null) color=intensityColor(cityLabel[cityKey]);
        else if(prefMaxScale[pref]!=null) color=intensityColor(prefLabel[pref]);
        ctx.fillStyle=color; ctx.strokeStyle='#1a1a1a'; ctx.lineWidth=0.5;
        const drawRing=coords=>{
          if(!coords.length)return;
          ctx.beginPath(); ctx.moveTo(toX(coords[0][0]),toY(coords[0][1]));
          for(let i=1;i<coords.length;i++)ctx.lineTo(toX(coords[i][0]),toY(coords[i][1]));
          ctx.closePath(); ctx.fill(); ctx.stroke();
        };
        const g=feat.geometry; if(!g)continue;
        if(g.type==='Polygon')g.coordinates.forEach(r=>drawRing(r));
        else if(g.type==='MultiPolygon')g.coordinates.forEach(p=>p.forEach(r=>drawRing(r)));
      }
      // 2パス: 都道府県境界（白）
      ctx.strokeStyle='rgba(255,255,255,0.35)'; ctx.lineWidth=1.2;
      const drawnPref=new Set();
      for(const feat of geo.features){
        const pref=feat.properties?.nam_ja||feat.properties?.N03_001||'';
        if(drawnPref.has(pref))continue; drawnPref.add(pref);
        const g=feat.geometry; if(!g)continue;
        const drawB=coords=>{
          if(!coords.length)return;
          ctx.beginPath(); ctx.moveTo(toX(coords[0][0]),toY(coords[0][1]));
          for(let i=1;i<coords.length;i++)ctx.lineTo(toX(coords[i][0]),toY(coords[i][1]));
          ctx.closePath(); ctx.stroke();
        };
        if(g.type==='Polygon')g.coordinates.forEach(r=>drawB(r));
        else if(g.type==='MultiPolygon')g.coordinates.forEach(p=>p.forEach(r=>drawB(r)));
      }
      // 3パス: 震度数字（市単位）
      const drawn=new Set();
      for(const feat of geo.features){
        const props=feat.properties||{};
        const pref=props.nam_ja||props.N03_001||''; const city='';
        const cityKey=pref+city;
        const isCity=city.endsWith('市');
        const key=isCity?cityKey:pref;
        if(drawn.has(key))continue;
        const label=isCity&&cityLabel[cityKey]?cityLabel[cityKey]:prefLabel[pref];
        if(!label)continue;
        drawn.add(key);
        const g=feat.geometry; if(!g)continue;
        let coords=[];
        if(g.type==='Polygon')coords=g.coordinates[0]||[];
        else if(g.type==='MultiPolygon'){
          let mx=0;
          for(const p of g.coordinates){if((p[0]||[]).length>mx){mx=(p[0]||[]).length;coords=p[0]||[];}}
        }
        if(!coords.length)continue;
        const cx=coords.reduce((s,c)=>s+c[0],0)/coords.length;
        const cy=coords.reduce((s,c)=>s+c[1],0)/coords.length;
        const px=toX(cx),py=toY(cy);
        if(px<PAD||px>W-PAD||py<PAD||py>H-PAD)continue;
        const bColor=isCity&&cityLabel[cityKey]?intensityColor(cityLabel[cityKey]):intensityColor(prefLabel[pref]);
        const bw=26,bh=26;
        ctx.fillStyle=bColor; ctx.strokeStyle='#ffffff'; ctx.lineWidth=2;
        ctx.fillRect(px-bw/2,py-bh/2,bw,bh); ctx.strokeRect(px-bw/2,py-bh/2,bw,bh);
        ctx.fillStyle='#ffffff'; ctx.font=FONT_NUM;
        ctx.textAlign='center'; ctx.textBaseline='middle';
        ctx.fillText(label,px,py);
        ctx.textAlign='left'; ctx.textBaseline='alphabetic';
      }
    }
    // 震源×印
    if(epicLat&&epicLng){
      const ex=toX(epicLng),ey=toY(epicLat),S=16;
      ctx.strokeStyle='#ffffff'; ctx.lineWidth=6;
      ctx.beginPath();ctx.moveTo(ex-S,ey-S);ctx.lineTo(ex+S,ey+S);ctx.stroke();
      ctx.beginPath();ctx.moveTo(ex+S,ey-S);ctx.lineTo(ex-S,ey+S);ctx.stroke();
      ctx.strokeStyle='#dd2222'; ctx.lineWidth=4;
      ctx.beginPath();ctx.moveTo(ex-S,ey-S);ctx.lineTo(ex+S,ey+S);ctx.stroke();
      ctx.beginPath();ctx.moveTo(ex+S,ey-S);ctx.lineTo(ex-S,ey+S);ctx.stroke();
    }
    return canvas.toBuffer('image/png');
  }catch(e){ console.error('[EEW] 地図生成エラー:',e.message,e.stack); return null; }
}

// p2pquake WebSocket接続
let eewWs = null;
function connectEewWebSocket() {
  try {
    const WebSocket = require('ws');
    eewWs = new WebSocket('wss://api.p2pquake.net/v2/ws');
    eewWs.on('open', ()=>console.log('[EEW] WebSocket接続完了'));
    eewWs.on('message', async(data)=>{
      try {
        const msg = JSON.parse(data.toString());
        // code 551: 地震情報 / code 556: 緊急地震速報（警報）
        if(msg.code!==551 && msg.code!==556) return;
        if(!discordClient) return;

        // EEWチャンネルが設定されているサーバーに送信
        const rows = (await dbQuery("SELECT guild_id,channel_id FROM guild_channels WHERE channel_type='eew'")).rows;
        if(!rows.length) return;

        const isEEW = msg.code===556;
        const eq = msg.earthquake||{};
        const hypo = eq.hypocenter||{};
        const maxInt = msg.points ? msg.points.reduce((m,p)=>Math.max(m,p.scale||0),0) : 0;
        const intLabel = scaleToLabel(maxInt);
        const color = isEEW ? 0xFFD700 : parseInt((intensityColor(intLabel)||'#7289da').replace('#',''),16);

        // 発生時刻をUNIX時間に変換
        let unixTime = Math.floor(Date.now()/1000);
        if(eq.time){ try{ unixTime=Math.floor(new Date(eq.time.replace(/\//g,'-')).getTime()/1000); }catch{} }
        const jstDate = new Date(unixTime*1000);
        const month = jstDate.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',month:'numeric'});
        const day   = jstDate.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',day:'numeric'});
        const hhmm  = jstDate.toLocaleString('ja-JP',{timeZone:'Asia/Tokyo',hour:'2-digit',minute:'2-digit',hour12:false});
        const timeLabel = `${month}月${day}日 ${hhmm}ごろ`;

        const tsunami = eq.domesticTsunami==='None'?'ありません':
          eq.domesticTsunami==='Unknown'||eq.domesticTsunami==='Checking'?'現在調査中です':
          eq.domesticTsunami==='NonEffective'?'若干の海面変動があるかもしれませんが、被害の心配はありません':
          eq.domesticTsunami==='Watch'?'津波注意報が発表されています':
          eq.domesticTsunami==='Warning'?'津波警報・大津波警報が発表されています':'不明';

        const description = isEEW
          ? `**緊急地震速報（警報）が発表されました。**\n強い揺れに警戒してください。`
          : `${timeLabel}、\n最大震度**${intLabel}**の地震がありました。\nこの地震による津波の心配は${tsunami}。\n- 震源：${hypo.name||'不明'}\n- 規模：M${hypo.magnitude??'不明'}\n- 深さ：${hypo.depth!=null?`${hypo.depth}km`:'不明'}\n-# 気象庁 各地の震度に関する情報｜<t:${unixTime}:s>`;

        const embed = {
          title: isEEW ? '緊急地震速報（警報）' : '## 地震情報',
          description,
          color,
          footer: {text: isEEW ? '気象庁 緊急地震速報' : '気象庁 各地の震度に関する情報'},
          timestamp: new Date(unixTime*1000).toISOString(),
        };

        // 緊急地震速報は全文黄色背景のためembedのcolorを黄色に
        for(const row of rows) {
          try {
            const ch = await discordClient.channels.fetch(row.channel_id).catch(()=>null);
            if(!ch) continue;

            // 地図PNG画像を生成して添付
            const mapPng = await generateQuakeMapPng(msg);
            const { AttachmentBuilder:AB } = require('discord.js');
            const files = mapPng ? [new AB(mapPng, {name:'quake_map.png'})] : [];
            const embedWithImg = mapPng ? {...embed, image:{url:'attachment://quake_map.png'}} : embed;
            await ch.send({content: isEEW?'🚨 **緊急地震速報（警報）**':null, embeds:[embedWithImg], files});
          } catch(e){console.error('[EEW] 送信エラー:',e.message);}
        }
      } catch(e){console.error('[EEW] メッセージ処理エラー:',e.message);}
    });
    eewWs.on('close', ()=>{
      console.log('[EEW] WebSocket切断。10秒後に再接続...');
      setTimeout(connectEewWebSocket, 10000);
    });
    eewWs.on('error', (e)=>console.error('[EEW] WebSocketエラー:',e.message));
  } catch(e) {
    console.error('[EEW] WebSocket初期化失敗:',e.message);
    setTimeout(connectEewWebSocket, 30000);
  }
}

// ============================================================
// サーバー起動
// ============================================================
app.listen(port, async()=>{
  console.log(`\n=== 湊音BOT 起動中 (ポート${port}) ===`);
  console.log('CHATWORK_API_TOKEN:', CHATWORK_API_TOKEN?'設定済':'未設定');
  console.log('DISCORD_BOT_TOKEN:', DISCORD_BOT_TOKEN?'設定済':'未設定');
  console.log('DISCORD_WEBHOOK_URL:', DISCORD_WEBHOOK_URL?'設定済':'未設定');
  console.log('DB_URL (raw):', RAW_DB_URL?'設定済':'未設定');
  const cs=buildConnectionString(RAW_DB_URL);
  console.log('DB_URL (変換後):', cs?cs.replace(/:[^@]+@/,':***@'):'未設定');

  const dbOk=await checkDbConnection();
  console.log('DB接続:', dbOk?'成功':'失敗');
  if(dbOk){
    await initializeDatabase();
    await seedHomeGuildChannels();
    await seedHomeGuildFeatures();
    // 起動時にChatwork名前を正常に戻す
    try{
      const p=new URLSearchParams(); p.append('name',BOT_NORMAL_NAME); if(BOT_NORMAL_ORG) p.append('organization_name',BOT_NORMAL_ORG);
      await axios.put('https://api.chatwork.com/v2/me',p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
      console.log(`[CW] 名前を「${BOT_NORMAL_NAME}」に設定したよ`);
    } catch(e){ console.error('[CW] 起動時名前設定失敗:',e.message); }
  } else {
    // DB失敗 → 名前変更
    try{
      const p=new URLSearchParams(); p.append('name','白玉 湊音(DB接続失敗)'); p.append('organization_name','');
      await axios.put('https://api.chatwork.com/v2/me',p,{headers:{'X-ChatWorkToken':CHATWORK_API_TOKEN}});
    } catch(e){ console.error('[CW] 起動時DB失敗名前設定失敗:',e.message); }
  }

  // メッセージカウント初期化
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE){
    try{
      const msgs=await CW.getRoomMessages(r);
      const jst=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Tokyo'}));
      const ts=Math.floor(new Date(jst.getFullYear(),jst.getMonth(),jst.getDate()).getTime()/1000);
      const counts={}; msgs.forEach(m=>{ if(m.send_time>=ts){ const id=m.account.account_id; counts[id]=(counts[id]||0)+1; } });
      mem.messageCounts.set(r,counts); mem.roomResetDates.set(r,jst.toISOString().split('T')[0]);
    } catch{}
    await new Promise(r=>setTimeout(r,1000));
  }

  // 起動通知
  for(const r of DIRECT_CHAT_WITH_DATE_CHANGE) await CW.send(r,'湊音が起動したよっ！').catch(()=>{});

  // 地震bot WebSocket接続開始（wsパッケージが必要）
  try {
    require('ws');
    // GeoJSONを起動時に事前ダウンロード（初回EEW時の遅延を防ぐ）
    loadMunicipalityGeoJson().catch(()=>{});
    connectEewWebSocket();
  } catch(e){ console.error('[EEW] wsパッケージ未インストール:', e.message); }

  console.log('=== 起動完了！ ===\n');
});
