# Synthetic provider responses

These fixtures are synthetic, allowlisted examples of the provider response
shapes Seed supports. Identifiers, addresses, timestamps, locations, pricing,
and lifecycle values are test data and do not describe a real account or rental.

`tests/pool-providers.test.ts` and `tests/provider-logs.test.ts` feed these to
the production provider clients. Request assertions check the production create
request, including image pins and SSH environment handling, without contacting
a provider.

These tests establish parser and recovery behavior for the represented response
shapes. They do not measure provider availability, scheduling, throughput,
hardware compatibility, or successful model execution.
