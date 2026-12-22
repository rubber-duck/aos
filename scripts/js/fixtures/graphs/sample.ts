// The same reader and layout run on this example and on every paste.
export const sample = `flowchart LR
  subgraph Ingress
    Edge --> API
  end
  subgraph compute[Compute Cluster]
    Router --> Cache --> Inference
  end
  subgraph Storage
    Vector[(Vector DB)] --> Shards[(Shards)] --> Archive[(Archive)]
  end
  Edge --> Router
  Edge --> Cache
  API -.-> Telemetry
  Router --> Vector
  Inference --> Vector
  Inference --> Shards`;
