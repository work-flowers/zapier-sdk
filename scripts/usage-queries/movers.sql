WITH r AS (
  SELECT workflow_id, workflow_name, created_at, DATE(created_at, 'Asia/Singapore') AS day, est_tasks, unmatched_steps, skipped_reason, status,
    IF(EXTRACT(DAY FROM DATE(created_at, 'Asia/Singapore')) >= 2,
       DATE_ADD(DATE_TRUNC(DATE(created_at, 'Asia/Singapore'), MONTH), INTERVAL 1 DAY),
       DATE_ADD(DATE_TRUNC(DATE_SUB(DATE(created_at, 'Asia/Singapore'), INTERVAL 1 MONTH), MONTH), INTERVAL 1 DAY)) AS ps
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
),
lr AS (SELECT DATE(MAX(created_at), 'Asia/Singapore') AS last_day FROM r)
SELECT r.workflow_id, ANY_VALUE(r.workflow_name) AS zap,
  ROUND(SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 7 DAY) AND r.day < lr.last_day, r.est_tasks, 0)) / 7, 1) AS last_7d_per_day,
  ROUND(SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 14 DAY) AND r.day < DATE_SUB(lr.last_day, INTERVAL 7 DAY), r.est_tasks, 0)) / 7, 1) AS prev_7d_per_day,
  ROUND((SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 7 DAY) AND r.day < lr.last_day, r.est_tasks, 0))
       - SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 14 DAY) AND r.day < DATE_SUB(lr.last_day, INTERVAL 7 DAY), r.est_tasks, 0))) / 7, 1) AS change_per_day,
  CAST(DATE_SUB(ANY_VALUE(lr.last_day), INTERVAL 7 DAY) AS STRING) AS window_start,
  CAST(DATE_SUB(ANY_VALUE(lr.last_day), INTERVAL 1 DAY) AS STRING) AS window_end
FROM r CROSS JOIN lr
WHERE r.day >= DATE_SUB(lr.last_day, INTERVAL 14 DAY) AND r.day < lr.last_day
GROUP BY r.workflow_id
HAVING last_7d_per_day <> prev_7d_per_day
ORDER BY ABS(change_per_day) DESC
