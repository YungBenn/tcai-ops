# TCAI Ops

Read-only operations assistant that lets Claude investigate production incidents across several Tencent Cloud accounts.

## Language

**Product**:
A Tencent Cloud offering, such as CLS or TKE.
_Avoid_: Service, Tencent service

**Service**:
One of our own applications, such as order-service.
_Avoid_: App, product, workload

**Account**:
One of the Tencent Cloud accounts we operate: ITDT, IT API or IT ESS.
_Avoid_: Tenant, environment, customer account

**Customer**:
The telco subscriber whose activity appears in the logs.
_Avoid_: Account, user, client

**Stand-in**:
A consistent replacement for a customer identifier. The same identifier has the same stand-in in every account.
_Avoid_: Mask, hash, alias
