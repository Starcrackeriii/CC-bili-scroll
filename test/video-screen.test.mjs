import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_MIN_PLAY,
  detectSoftAd,
  parseDurationSeconds,
  screenVideoList,
} from '../lib/video-screen.mjs'

const NOW = Date.parse('2026-12-24T12:00:00.000Z')
const daysAgo = (days) => Math.floor((NOW - days * 86_400_000) / 1000)

test('parseDurationSeconds handles MM:SS, HH:MM:SS, raw seconds, and invalid values', () => {
  assert.equal(parseDurationSeconds('12:34'), 754)
  assert.equal(parseDurationSeconds('1:02:03'), 3723)
  assert.equal(parseDurationSeconds(300), 300)
  assert.equal(parseDurationSeconds('300'), 300)
  assert.equal(parseDurationSeconds(''), 0)
  assert.equal(parseDurationSeconds('bad'), 0)
})

test('detectSoftAd catches course selling, lead-gen, and Doubao beginner tutorials without flagging technical videos', () => {
  assert.equal(detectSoftAd({ title: '豆包教程：3天学会AI智能体，加微信领取资料' }).matched, true)
  assert.equal(detectSoftAd({ title: 'AI 变现训练营，零基础保姆级教程' }).matched, true)
  assert.equal(detectSoftAd({ title: '深评 GLM-5.4：Loop 架构与显存账本', description: '开源模型技术分析' }).matched, false)
})

test('screenVideoList drops low-play and soft-ad videos and ranks the rest by composite score', () => {
  const payload = {
    keyword: 'AI Agent',
    count: 5,
    videos: [
      {
        bvid: 'BV1aaaaaaaaa', title: '低播放技术分析', play: 1000,
        duration: '10:00', pubdate: daysAgo(0),
      },
      {
        bvid: 'BV1bbbbbbbbb', title: '豆包教程：3天学会AI变现', description: '加微信领取资料',
        play: 100_000, duration: '5:00', pubdate: daysAgo(0),
      },
      {
        bvid: 'BV1ccccccccc', title: '旧的高播放AI Agent深度解析',
        play: 200_000, duration: '15:00', pubdate: daysAgo(20),
      },
      {
        bvid: 'BV1ddddddddd', title: '新的高播放AI Agent深度解析',
        play: 120_000, duration: '12:00', pubdate: daysAgo(0),
      },
      {
        bvid: 'BV1eeeeeeeee', title: '短视频快讯',
        play: 50_000, duration: '0:25', pubdate: daysAgo(5),
      },
    ],
  }
  const out = screenVideoList(payload, { minPlay: DEFAULT_MIN_PLAY, now: NOW })
  assert.equal(out.screening.total, 5)
  assert.equal(out.screening.kept, 3)
  assert.equal(out.screening.dropped_play, 1)
  assert.equal(out.screening.dropped_soft_ad, 1)
  assert.deepEqual(out.videos.map((video) => video.bvid), [
    'BV1ddddddddd', 'BV1ccccccccc', 'BV1eeeeeeeee',
  ])
  assert.equal(out.videos[0].duration_sec, 720)
  assert.ok(out.videos[0].screen_score > out.videos[1].screen_score)
  assert.ok(out.videos[1].screen_score > out.videos[2].screen_score)
  assert.equal(typeof out.videos[0].screen_parts.play, 'number')
})
