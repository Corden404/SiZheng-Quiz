const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const html = fs.readFileSync("index.html", "utf8");

test("latest update explains how to import a private bank and its limits", () => {
  const listStart = html.indexOf("const announcementsList = [");
  const latest = html.slice(listStart, html.indexOf("version: 8,", listStart));
  assert.match(latest, /announcementsList = \[\s*\{\s*version: 9,\s*type: "update"/);
  assert.match(latest, /date: "2026-12-30"/);
  assert.match(latest, /导入题库.*个人中心.*我的题库/);
  assert.match(latest, /AI.*图片.*SVG.*首页切换/);
  assert.match(latest, /每个账号.*10 个/);
  assert.match(latest, /每个题库.*2,000 题/);
  assert.match(latest, /总容量.*10 MB/);
  assert.match(latest, /所有题库共用.*图片计入总容量/);
  assert.match(latest, /首次上传.*验证邮箱/);
  assert.match(latest, /仅自己可见.*分享功能正在开发中/);
  assert.doesNotMatch(latest, /归档|灰度/);
});

test("update history retains practice, chapter progress and note visibility", () => {
  const latest = html.slice(html.indexOf("version: 8,"), html.indexOf("version: 7,"));
  assert.match(latest, /date: "2026-12-19"/);
  assert.match(latest, /继续上次练习.*练习已同步.*仅保存在本机/);
  assert.match(latest, /学习进度.*错题率.*完成率/);
  assert.match(latest, /重练本轮错题.*继续未答题/);
  assert.match(latest, /解题广场.*收藏.*私人笔记.*主动发布.*撤回/);
});

test("update history retains both email password reset entry points", () => {
  const versionSeven = html.slice(html.indexOf("version: 7,"), html.indexOf("version: 6,"));
  assert.match(versionSeven, /新增邮箱重置密码功能/);
  assert.match(versionSeven, /忘记密码？.*注册邮箱.*邮件中的链接/);
  assert.match(versionSeven, /账号管理.*通过邮箱重置密码/);
});

test("update history retains the quiz page experience improvements", () => {
  const listStart = html.indexOf("const announcementsList = [");
  const versionSix = html.indexOf("version: 6", listStart);
  const versionFive = html.indexOf("version: 5", listStart);

  assert.ok(versionSix > listStart, "version 6 announcement should exist");
  assert.ok(versionSix < versionFive, "version 6 should precede version 5");
  assert.match(html, /title: "📱 刷题页体验优化"/);
  assert.match(html, /date: "2026-06-30"/);
  assert.match(html, /本次更新优化了刷题页的移动端和桌面端使用体验/);
  assert.match(html, /新增答题卡：可查看当前练习的已做\/未做进度，并快速跳转到指定题目。/);
  assert.match(html, /新增滑动切题：移动端可左右滑动切换上一题\/下一题，纵向滚动和文字输入不受影响。/);
});
