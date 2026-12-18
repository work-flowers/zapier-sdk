SELECT
  CAST(DATE(created_at, 'Asia/Singapore') AS STRING) AS day,
  workflow_id,
  ANY_VALUE(workflow_name) AS zap,
  CONCAT(CAST(DATE(created_at, 'Asia/Singapore') AS STRING), '/', workflow_id) AS row_key,
  COUNT(*) AS runs,
  SUM(est_tasks) AS est_tasks
FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
GROUP BY day, workflow_id, row_key
HAVING est_tasks > 0
ORDER BY day, est_tasks DESC
