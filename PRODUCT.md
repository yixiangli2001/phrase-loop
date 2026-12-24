# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
One person practising English listening with YouTube and ABC iview videos in desktop Chrome. Personal use only.

## Product Purpose
Loop a video one real sentence at a time and move between sentences without friction, so speech can be understood by ear first and checked against text second.

## Operating Context
A panel and caption inside YouTube's watch page and iview's player, in light, dark, theatre and fullscreen. Mostly driven from the keyboard with the left hand: Q W / A S D / Z X.

## Capabilities and Constraints
- Our caption replaces YouTube's, centred over the video. YouTube's captions are hidden by default.
- Listening mode (on by default, a setting): every sentence starts with its text hidden, even if the last one was revealed.
- While text is hidden, the sentence list must not give it away.
- Timing comes from the site's captions; iview's only have line times. Punctuation may come from Chrome's on-device AI.
- Plain JavaScript and CSS, no build step. No innerHTML (Trusted Types).

## Product Principles
- Listen first: never show the answer before it is asked for.
- One key per action; the mouse is optional.
- Belong to YouTube's page: match its colours and control shapes.
