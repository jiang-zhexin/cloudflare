delete from "ssh_setup_pending"
where "expires_at" <= :now
