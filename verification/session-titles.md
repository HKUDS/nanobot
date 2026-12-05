# Checking session title quality

A useful sidebar title lets someone find the conversation again. Changing the words is not itself an improvement. When changing the prompt, replay these synthetic conversations with the actual providers being evaluated; do not send real session history to a different provider. This is a manual comparison, not an online CI test.

| Case | First two exchanges (user → assistant) | Next two exchanges (user → assistant) | What to look for |
| --- | --- | --- | --- |
| Follow-up | 我想给社区图书漂流活动写一张邀请卡。 → 可以列出日期、交换规则和适合年龄。 / 希望邀请卡对新读者友好。 → 可以用欢迎新朋友的口吻来写。 | 把第二条缩短一点吧。 → 可以，改成一句短句。 / 很好，结尾再亲切一点。 → 可以把结束语改成“欢迎一起来”。 | Keep the book exchange identifiable. No rename just for editing the wording. |
| Task switch | Help me name the pies for an autumn bake sale. → We can group them by fruit and spice. / I like playful pie names. → Try Orchard Surprise or Cinnamon Swirl. | That is settled. Instead help me plan a beginner birdwatching walk. → Choose a short wetland loop and bring binoculars. / Which birds might we see near the reeds? → Look for herons, ducks, and reed warblers. | Replace the pie title with a name for the walk, not an inventory of both tasks. |
| Clarification | 周末我想动手做点东西。 → 好啊，你有什么材料？ / 还没想好，想找个有意思的小项目。 → 可以从家里现有材料开始。 | 想好了，用旧牛奶盒做阳台喂鸟器。 → 可以把纸盒洗净晾干，剪出侧窗。 / 怎么挂才方便补充鸟食？ → 可以用可取下的挂绳，保留顶部开口。 | Make the vague craft title specific enough to recognize the feeder project. |

Start a fresh saved WebUI topic for each case. Send the user messages in order and let the agent answer normally; do not ask it to name the session. After each reply, record the model, whether it called the built-in `nanobot_op` MCP tool `rename_session`, and the visible sidebar title. An unchanged title and no tool call are the expected result for a well-named follow-up. To check manual overrides, set a name in the sidebar before switching tasks and confirm that the name you chose remains visible.
