CREATE TABLE public_inference_capacity (
  period_end bigint NOT NULL,
  scope text NOT NULL,
  reserved bigint NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  PRIMARY KEY (period_end, scope)
);

CREATE TABLE public_inference_permits (
  id uuid PRIMARY KEY,
  period_end bigint NOT NULL,
  scopes text[] NOT NULL,
  maximum bigint NOT NULL CHECK (maximum > 0),
  cost_upper bigint NOT NULL CHECK (cost_upper BETWEEN 0 AND maximum),
  captured bigint NOT NULL DEFAULT 0 CHECK (captured >= 0),
  released bigint NOT NULL DEFAULT 0 CHECK (released BETWEEN 0 AND maximum)
);
CREATE INDEX public_inference_permits_period ON public_inference_permits (period_end);
