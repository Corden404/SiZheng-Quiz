const assert = require("node:assert/strict");
const fs = require("node:fs");
const test = require("node:test");

const html = fs.readFileSync("index.html", "utf8");

test("latest update covers practice, chapter progress and note visibility", () => {
  const listStart = html.indexOf("const announcementsList = [");
  const latest = html.slice(listStart, html.indexOf("version: 7,", listStart));
  assert.match(latest, /announcementsList = \[\s*\{\s*version: 8,\s*type: "update"/);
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
