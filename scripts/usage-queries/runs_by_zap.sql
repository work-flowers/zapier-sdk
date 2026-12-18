WITH r AS (
  SELECT workflow_id, workflow_name, created_at, DATE(created_at, 'Asia/Singapore') AS day, est_tasks, unmatched_steps, skipped_reason, status,
    IF(EXTRACT(DAY FROM DATE(created_at, 'Asia/Singapore')) >= 2,
       DATE_ADD(DATE_TRUNC(DATE(created_at, 'Asia/Singapore'), MONTH), INTERVAL 1 DAY),
       DATE_ADD(DATE_TRUNC(DATE_SUB(DATE(created_at, 'Asia/Singapore'), INTERVAL 1 MONTH), MONTH), INTERVAL 1 DAY)) AS ps
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
),
z AS (SELECT ps, workflow_name, COUNT(*) AS runs FROM r GROUP BY ps, workflow_name),
top AS (SELECT ps, workflow_name FROM z QUALIFY ROW_NUMBER() OVER (PARTITION BY ps ORDER BY runs DESC) <= 6)
SELECT CAST(r.day AS STRING) AS day, CAST(r.ps AS STRING) AS period_start,
  IF(top.workflow_name IS NULL, 'Other Zaps', r.workflow_name) AS zap,
  COUNT(*) AS runs
FROM r LEFT JOIN top ON top.ps = r.ps AND top.workflow_name = r.workflow_name
GROUP BY day, period_start, zap
ORDER BY day, zap
