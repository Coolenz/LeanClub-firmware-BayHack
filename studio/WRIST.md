# 手腕 IMU 采集与后处理

使用 Node.js 24，运行 start-wrist.cmd，在 Chrome 或 Edge 打开 http://127.0.0.1:8767/ 。选择左腕或右腕，一次开始到停止录一整组，做完去程和回程算一次。保存后在记录中确认实际次数。4 组为每项的参考目标，进度按本机累计保存的组数计算。

每组在 recordings/wrist/ 下保留 frames.txt（通过协议校验的 M2 原始帧）、raw.csv（九轴整数）和 meta.json。停止或断连时写入同目录下的 wrist.sqlite，服务重启时补录已落盘的帧。请一起备份该目录，动作边界只在数据库中保存。

- sets.id 为组标识。target_reps 是计划次数，actual_reps 为人工确认值，未确认时为 NULL。status 分为 saved、lost、unfinished。旧记录不推断次数。
- samples.frame_no 从 1 起按接收顺序编号，t_us 是设备微秒时钟。ax 至 mz 是未缩放的原始整数。
- reps.rep_no 从 1 起编号。正常保存时按目标预留行，确认后按实际次数调整。start_frame 和 end_frame 为组内首尾帧号，均含端点。待后处理切分前保持 NULL。已有边界时禁止通过减少次数删除标注。

按组读取已确认做了 8 次的卧推，后处理时跨组重置时间基准，检查 missing、gaps、irregular、rejected。

~~~sql
SELECT s.id, s.wrist, s.missing, s.gaps, s.irregular, s.rejected, f.*
FROM sets AS s JOIN samples AS f ON f.set_id = s.id
WHERE s.exercise = '卧推' AND s.status = 'saved' AND s.actual_reps = 8
ORDER BY s.started, s.id, f.frame_no;
~~~
