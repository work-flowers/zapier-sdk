WITH r AS (
  SELECT workflow_id, workflow_name, created_at, DATE(created_at, 'Asia/Singapore') AS day, est_tasks, unmatched_steps, skipped_reason, status,
    IF(EXTRACT(DAY FROM DATE(created_at, 'Asia/Singapore')) >= 2,
       DATE_ADD(DATE_TRUNC(DATE(created_at, 'Asia/Singapore'), MONTH), INTERVAL 1 DAY),
       DATE_ADD(DATE_TRUNC(DATE_SUB(DATE(created_at, 'Asia/Singapore'), INTERVAL 1 MONTH), MONTH), INTERVAL 1 DAY)) AS ps
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
),
lr AS (SELECT MAX(created_at) AS last_run FROM r),
per AS (
  SELECT ps, TIMESTAMP_DIFF(LEAST(ANY_VALUE(lr.last_run), TIMESTAMP(DATETIME(DATE_ADD(ps, INTERVAL 1 MONTH)), 'Asia/Singapore')),
                            TIMESTAMP(DATETIME(ps), 'Asia/Singapore'), SECOND) AS elapsed_s
  FROM r CROSS JOIN lr GROUP BY ps
),
cur AS (
  SELECT ps, workflow_id, ANY_VALUE(workflow_name) AS zap, COUNT(*) AS runs, SUM(est_tasks) AS tasks
  FROM r GROUP BY ps, workflow_id
),
prv AS (
  SELECT per.ps, r.workflow_id, ANY_VALUE(r.workflow_name) AS zap, SUM(r.est_tasks) AS prev_tasks
  FROM per JOIN r ON r.ps = DATE_SUB(per.ps, INTERVAL 1 MONTH)
   AND r.created_at < TIMESTAMP_ADD(TIMESTAMP(DATETIME(r.ps), 'Asia/Singapore'), INTERVAL per.elapsed_s SECOND)
  GROUP BY per.ps, r.workflow_id
)
SELECT
  CAST(COALESCE(cur.ps, prv.ps) AS STRING) AS period_start,
  COALESCE(cur.workflow_id, prv.workflow_id) AS workflow_id,
  COALESCE(cur.zap, prv.zap) AS zap,
  CONCAT(CAST(COALESCE(cur.ps, prv.ps) AS STRING), '/', COALESCE(cur.workflow_id, prv.workflow_id)) AS row_key,
  COALESCE(cur.runs, 0) AS runs,
  COALESCE(cur.tasks, 0) AS tasks,
  ROUND(SAFE_DIVIDE(cur.tasks, cur.runs), 2) AS tasks_per_run,
  COALESCE(prv.prev_tasks, 0) AS prev_same_point,
  COALESCE(cur.tasks, 0) - COALESCE(prv.prev_tasks, 0) AS change
FROM cur FULL OUTER JOIN prv ON cur.ps = prv.ps AND cur.workflow_id = prv.workflow_id
WHERE COALESCE(cur.tasks, 0) > 0 OR COALESCE(prv.prev_tasks, 0) > 0
ORDER BY period_start DESC, tasks DESC
