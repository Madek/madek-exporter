(ns madek.app.front.utils.madek-url-test
  (:require
   [clojure.test :refer [deftest is testing]]
   [madek.app.front.utils.madek-url :as madek-url]))

(deftest tokens-url-prefers-form-over-jvm-staging-default
  (testing "form URL wins over JVM startup staging default"
    (is (= "https://medienarchiv.zhdk.ch/my/tokens"
           (madek-url/tokens-url
            "https://medienarchiv.zhdk.ch"
            "https://staging.madek.zhdk.ch"))))
  (testing "trailing slash on form URL is stripped"
    (is (= "https://medienarchiv.zhdk.ch/my/tokens"
           (madek-url/tokens-url
            "https://medienarchiv.zhdk.ch/"
            "https://staging.madek.zhdk.ch"))))
  (testing "blank form falls back to connection URL"
    (is (= "https://staging.madek.zhdk.ch/my/tokens"
           (madek-url/tokens-url nil "https://staging.madek.zhdk.ch")))
    (is (= "https://staging.madek.zhdk.ch/my/tokens"
           (madek-url/tokens-url "  " "https://staging.madek.zhdk.ch"))))
  (testing "blank form and connection use default"
    (is (= (str madek-url/default-madek-url "/my/tokens")
           (madek-url/tokens-url nil nil)))))
