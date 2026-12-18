WITH r AS (
  SELECT workflow_id, workflow_name, created_at, DATE(created_at, 'Asia/Singapore') AS day, est_tasks, unmatched_steps, skipped_reason, status,
    IF(EXTRACT(DAY FROM DATE(created_at, 'Asia/Singapore')) >= 2,
       DATE_ADD(DATE_TRUNC(DATE(created_at, 'Asia/Singapore'), MONTH), INTERVAL 1 DAY),
       DATE_ADD(DATE_TRUNC(DATE_SUB(DATE(created_at, 'Asia/Singapore'), INTERVAL 1 MONTH), MONTH), INTERVAL 1 DAY)) AS ps
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
),
d AS (
  SELECT day, ps, COUNT(*) AS runs, COUNTIF(skipped_reason IS NOT NULL) AS skipped_runs,
    COUNTIF(status = 'failed') AS failed_runs, SUM(est_tasks) AS est_tasks
  FROM r GROUP BY day, ps
)
SELECT CAST(day AS STRING) AS day, CAST(ps AS STRING) AS period_start, runs, skipped_runs, failed_runs, est_tasks
FROM d ORDER BY day
