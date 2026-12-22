import { defineAuth } from "@aws-amplify/backend";
import { postConfirmation } from "./post-confirmation/resource";

// Only an administrator can designate the coach. Self-signups are athletes.
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
  groups: ["Coaches", "Athletes"],
  triggers: { postConfirmation },
  access: (allow) => [
    allow.resource(postConfirmation).to(["listGroupsForUser", "addUserToGroup"]),
  ],
});
