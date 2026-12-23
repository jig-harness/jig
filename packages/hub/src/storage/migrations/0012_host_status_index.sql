-- Page one host's status reports in observed-time and record order without sorting.
CREATE INDEX host_status_observed ON observation(p, observed_ms) WHERE source='host-status';
